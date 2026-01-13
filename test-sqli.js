// Test file for fork PR scanning
const db = require('./db');

function getUser(req) {
  const id = req.params.id;
  // SQL injection vulnerability
  return db.query(`SELECT * FROM users WHERE id = '${id}'`);
}

module.exports = { getUser };
