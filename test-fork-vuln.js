// Test file with XSS vulnerability from fork
const html = `<div>${userInput}</div>`;
document.innerHTML = html;
