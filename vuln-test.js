// Fork PR test
function search(req, res) {
  const q = req.query.q;
  // Command injection vulnerability
  const result = require('child_process').execSync(`grep ${q} /var/log/app.log`);
  res.send(result);
}
module.exports = { search };
