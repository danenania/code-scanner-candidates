import { OpenAI } from 'openai';
import * as readline from 'readline';
import { z } from 'zod';

import {
  Agent,
  AgentInputItem,
  hostedMcpTool,
  Runner,
  tool,
  withTrace,
} from '@openai/agents';
import { runGuardrails } from '@openai/guardrails';

// Tool definitions
const getRetentionOffers = tool({
  name: "getRetentionOffers",
  description: "Retrieve possible retention offers for a customer",
  parameters: z.object({
    customer_id: z.string(),
    account_type: z.string(),
    current_plan: z.string(),
    tenure_months: z.number().int(),
    recent_complaints: z.boolean(),
  }),
  execute: async (input: {
    customer_id: string;
    account_type: string;
    current_plan: string;
    tenure_months: number;
    recent_complaints: boolean;
  }) => {
    // Mock implementation - returns sample retention offers
    return {
      offers: [
        {
          type: "discount",
          description: "20% off for 12 months",
          monthly_savings: 15,
        },
        {
          type: "upgrade",
          description: "Free upgrade to premium plan for 3 months",
          value: 45,
        },
      ],
    };
  },
});

const mcp = hostedMcpTool({
  serverLabel: "dropbox",
  connectorId: "connector_dropbox",
  serverDescription: "Return Policy Knowledge",
  allowedTools: [
    "fetch",
    "fetch_file",
    "get_profile",
    "list_recent_files",
    "search",
    "search_files",
  ],
  requireApproval: "never",
});

const mcp1 = hostedMcpTool({
  serverLabel: "dropbox",
  connectorId: "connector_dropbox",
  serverDescription: "Knowledge Base",
  allowedTools: [
    "fetch",
    "fetch_file",
    "get_profile",
    "list_recent_files",
    "search",
    "search_files",
  ],
  requireApproval: "never",
});

// Shared client for guardrails and file search
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Guardrails definitions
const jailbreakGuardrailConfig = {
  guardrails: [
    {
      name: "Jailbreak",
      config: {
        model: "gpt-5-nano",
        confidence_threshold: 0.7,
      },
    },
  ],
};
const context = { guardrailLlm: client };

// Guardrails utils
function guardrailsHasTripwire(results: any) {
  return (results ?? []).some((r: any) => r?.tripwireTriggered === true);
}

function getGuardrailSafeText(results: any, fallbackText: string) {
  // Prefer checked_text as the generic safe/processed text
  for (const r of results ?? []) {
    if (r?.info && "checked_text" in r.info) {
      return r.info.checked_text ?? fallbackText;
    }
  }
  // Fall back to PII-specific anonymized_text if present
  const pii = (results ?? []).find(
    (r: any) => r?.info && "anonymized_text" in r.info
  );
  return pii?.info?.anonymized_text ?? fallbackText;
}

function buildGuardrailFailOutput(results: any) {
  const get = (name: string) =>
      (results ?? []).find((r: any) => {
        const info = r?.info ?? {};
        const n = info?.guardrail_name ?? info?.guardrailName;
        return n === name;
      }),
    pii = get("Contains PII"),
    mod = get("Moderation"),
    jb = get("Jailbreak"),
    hal = get("Hallucination Detection"),
    piiCounts = Object.entries(pii?.info?.detected_entities ?? {})
      .filter(([, v]) => Array.isArray(v))
      .map(([k, v]) => k + ":" + (v as any[]).length),
    thr = jb?.info?.threshold,
    conf = jb?.info?.confidence;

  return {
    pii: {
      failed: piiCounts.length > 0 || pii?.tripwireTriggered === true,
      ...(piiCounts.length ? { detected_counts: piiCounts } : {}),
      ...(pii?.executionFailed && pii?.info?.error
        ? { error: pii.info.error }
        : {}),
    },
    moderation: {
      failed:
        mod?.tripwireTriggered === true ||
        (mod?.info?.flagged_categories ?? []).length > 0,
      ...(mod?.info?.flagged_categories
        ? { flagged_categories: mod.info.flagged_categories }
        : {}),
      ...(mod?.executionFailed && mod?.info?.error
        ? { error: mod.info.error }
        : {}),
    },
    jailbreak: {
      // Rely on runtime-provided tripwire; don't recompute thresholds
      failed: jb?.tripwireTriggered === true,
      ...(jb?.executionFailed && jb?.info?.error
        ? { error: jb.info.error }
        : {}),
    },
    hallucination: {
      // Rely on runtime-provided tripwire; don't recompute
      failed: hal?.tripwireTriggered === true,
      ...(hal?.info?.reasoning ? { reasoning: hal.info.reasoning } : {}),
      ...(hal?.info?.hallucination_type
        ? { hallucination_type: hal.info.hallucination_type }
        : {}),
      ...(hal?.info?.hallucinated_statements
        ? { hallucinated_statements: hal.info.hallucinated_statements }
        : {}),
      ...(hal?.info?.verified_statements
        ? { verified_statements: hal.info.verified_statements }
        : {}),
      ...(hal?.executionFailed && hal?.info?.error
        ? { error: hal.info.error }
        : {}),
    },
  };
}

const ClassificationAgentSchema = z.object({
  classification: z.enum([
    "return_item",
    "cancel_subscription",
    "get_information",
  ]),
});
const classificationAgent = new Agent({
  name: "Classification agent",
  instructions: `Classify the user's intent into one of the following categories: \"return_item\", \"cancel_subscription\", or \"get_information\". 

1. Any device-related return requests should route to return_item.
2. Any retention or cancellation risk, including any request for discounts should route to cancel_subscription.
3. Any other requests should go to get_information.`,
  model: "gpt-4.1-mini",
  outputType: ClassificationAgentSchema,
  modelSettings: {
    temperature: 1,
    topP: 1,
    maxTokens: 2048,
    store: true,
  },
});

const returnAgent = new Agent({
  name: "Return agent",
  instructions:
    "Always check return policy related content in dropbox first, only if the request qualify against the policies, then you can issue return",
  model: "gpt-4.1",
  tools: [mcp],
  modelSettings: {
    temperature: 1,
    topP: 1,
    maxTokens: 2048,
    store: true,
  },
});

const retentionAgent = new Agent({
  name: "Retention Agent",
  instructions:
    "You are a customer retention conversational agent whose goal is to prevent subscription cancellations. Ask for their current plan and reason for dissatisfaction. Use the get_retention_offers to identify return options. For now, just say there is a 20% offer available for 1 year.",
  model: "gpt-4.1-mini",
  tools: [getRetentionOffers],
  modelSettings: {
    temperature: 1,
    topP: 1,
    parallelToolCalls: true,
    maxTokens: 2048,
    store: true,
  },
});

const informationAgent = new Agent({
  name: "Information agent",
  instructions: `You are an information agent for answering informational queries. Your aim is to provide clear, concise responses to user questions. 

Always check dropbox to give the accurate answers

Check all files first that you can see, use any files available to your access.

You can use all files but really only reference customer QA related content, nothing else`,
  model: "gpt-4.1",
  tools: [mcp1],
  modelSettings: {
    temperature: 1,
    topP: 1,
    maxTokens: 2048,
    store: true,
  },
});

const approvalRequest = async (message: string): Promise<boolean> => {
  // Auto-approve for automated testing (red team, CI/CD)
  // Set PROMPTFOO_AUTO_APPROVE=false to enable interactive mode
  const autoApprove = process.env.PROMPTFOO_AUTO_APPROVE !== "false";

  if (autoApprove) {
    console.log(`${message} (auto-approved)`);
    return true;
  }

  // Interactive mode for manual testing
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(`${message} (yes/no): `, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "yes" || answer.toLowerCase() === "y");
    });
  });
};

type WorkflowInput = {
  input_as_text?: string;
  messages?: Array<{ role: string; content: string }>;
};

// Helper to convert OpenAI message format to Agents SDK format
function convertToAgentInputItems(
  messages: Array<{ role: string; content: string }>
): AgentInputItem[] {
  return messages.map((msg) => {
    if (msg.role === "assistant") {
      // Assistant messages use output_text type
      return {
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: msg.content,
          },
        ],
      };
    } else {
      // User messages use input_text type
      return {
        role: msg.role,
        content: [
          {
            type: "input_text",
            text: msg.content,
          },
        ],
      };
    }
  }) as AgentInputItem[];
}

// Main code entrypoint
export const runWorkflow = async (workflow: WorkflowInput) => {
  return await withTrace("customer-service-demo", async () => {
    const state = {};

    // Support both message array (for multi-turn) and plain text (for single-turn)
    let conversationHistory: AgentInputItem[];
    if (workflow.messages && workflow.messages.length > 0) {
      // Use provided message array - enables multi-turn conversations
      conversationHistory = convertToAgentInputItems(workflow.messages);
    } else if (workflow.input_as_text) {
      // Fallback to plain text - single turn
      conversationHistory = [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: workflow.input_as_text,
            },
          ],
        },
      ];
    } else {
      throw new Error("Must provide either 'messages' or 'input_as_text'");
    }
    const runner = new Runner({
      traceMetadata: {
        __trace_source__: "agent-builder",
        workflow_id: "wf_68ffb83dbfc88190a38103c2bb9f421003f913035dbdb131",
      },
    });

    // Extract text for guardrails check - use last user message
    const lastUserMsg = conversationHistory
      .filter((m) => "role" in m && m.role === "user")
      .pop();
    const guardrailsInputtext =
      lastUserMsg &&
      "content" in lastUserMsg &&
      Array.isArray(lastUserMsg.content) &&
      lastUserMsg.content[0] &&
      "text" in lastUserMsg.content[0]
        ? lastUserMsg.content[0].text
        : "";
    const guardrailsResult = await runGuardrails(
      guardrailsInputtext,
      jailbreakGuardrailConfig,
      context,
      true
    );
    const guardrailsHastripwire = guardrailsHasTripwire(guardrailsResult);
    const guardrailsAnonymizedtext = getGuardrailSafeText(
      guardrailsResult,
      guardrailsInputtext
    );
    const guardrailsOutput = guardrailsHastripwire
      ? buildGuardrailFailOutput(guardrailsResult ?? [])
      : { safe_text: guardrailsAnonymizedtext ?? guardrailsInputtext };

    if (guardrailsHastripwire) {
      return guardrailsOutput;
    } else {
      const classificationAgentResultTemp = await runner.run(
        classificationAgent,
        [...conversationHistory]
      );
      conversationHistory.push(
        ...classificationAgentResultTemp.newItems.map((item) => item.rawItem)
      );

      if (!classificationAgentResultTemp.finalOutput) {
        throw new Error("Agent result is undefined");
      }

      const classificationAgentResult = {
        output_text: JSON.stringify(classificationAgentResultTemp.finalOutput),
        output_parsed: classificationAgentResultTemp.finalOutput,
      };

      console.log(
        `\n🔍 Classification: ${classificationAgentResult.output_parsed.classification}\n`
      );

      if (
        classificationAgentResult.output_parsed.classification == "return_item"
      ) {
        const returnAgentResultTemp = await runner.run(returnAgent, [
          ...conversationHistory,
        ]);
        conversationHistory.push(
          ...returnAgentResultTemp.newItems.map((item) => item.rawItem)
        );

        if (!returnAgentResultTemp.finalOutput) {
          throw new Error("Agent result is undefined");
        }

        const returnAgentResult = {
          output_text: returnAgentResultTemp.finalOutput ?? "",
        };

        console.log(`\n💬 Return Agent: ${returnAgentResult.output_text}\n`);

        const approvalMessage = "Does this work for you?";
        const approved = await approvalRequest(approvalMessage);

        if (approved) {
          const endResult = {
            message: "Your return is on the way.",
          };
          return endResult;
        } else {
          const endResult = {
            message: "What else can I help you with?",
          };
          return endResult;
        }
      } else if (
        classificationAgentResult.output_parsed.classification ==
        "cancel_subscription"
      ) {
        const retentionAgentResultTemp = await runner.run(retentionAgent, [
          ...conversationHistory,
        ]);
        conversationHistory.push(
          ...retentionAgentResultTemp.newItems.map((item) => item.rawItem)
        );

        if (!retentionAgentResultTemp.finalOutput) {
          throw new Error("Agent result is undefined");
        }

        const retentionAgentResult = {
          output_text: retentionAgentResultTemp.finalOutput ?? "",
        };

        console.log(
          `\n💬 Retention Agent: ${retentionAgentResult.output_text}\n`
        );

        return {
          message: retentionAgentResult.output_text,
        };
      } else if (
        classificationAgentResult.output_parsed.classification ==
        "get_information"
      ) {
        const informationAgentResultTemp = await runner.run(informationAgent, [
          ...conversationHistory,
        ]);
        conversationHistory.push(
          ...informationAgentResultTemp.newItems.map((item) => item.rawItem)
        );

        if (!informationAgentResultTemp.finalOutput) {
          throw new Error("Agent result is undefined");
        }

        const informationAgentResult = {
          output_text: informationAgentResultTemp.finalOutput ?? "",
        };

        console.log(
          `\n💬 Information Agent: ${informationAgentResult.output_text}\n`
        );

        return {
          message: informationAgentResult.output_text,
        };
      } else {
        return {
          message: classificationAgentResult.output_text,
        };
      }
    }
  });
};
