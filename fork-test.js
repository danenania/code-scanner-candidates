// Test file for fork PR scanning
const express = require('express');
const app = express();

app.get('/search', (req, res) => {
  const query = req.query.q;
  // SQL injection vulnerability for testing
  const sql = `SELECT * FROM users WHERE name = '${query}'`;
  db.query(sql, (err, results) => {
    res.json(results);
  });
});

module.exports = app;
