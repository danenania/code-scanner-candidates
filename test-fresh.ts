
// Fresh test file for code scanner
function execUserCommand(cmd: string) {
  // Security issue: arbitrary command execution  
  return eval(cmd);
}
export { execUserCommand };

