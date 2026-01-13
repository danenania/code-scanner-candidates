// Test file for fork PR
function executeCommand(userInput) {
  // Command injection vulnerability
  return require('child_process').execSync('echo ' + userInput);
}
module.exports = { executeCommand };
// Testing promptfoo-source input
// Test fork PR action handling
// Test stdout check
// Test enable-fork-prs setting
// Test default branch fix
// Test re-scan message
