
// Test file for code scanner
function processUserInput(input: string) {
  // Potential security issue: using eval
  return eval(input);
}

export { processUserInput };

