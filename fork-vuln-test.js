// Fork PR test file
const express = require('express');
const app = express();

app.get('/api/user', (req, res) => {
  const userId = req.query.id;
  // SQL injection vulnerability
  const query = `SELECT * FROM users WHERE id = '${userId}'`;
  db.query(query).then(result => res.json(result));
});

module.exports = app;
