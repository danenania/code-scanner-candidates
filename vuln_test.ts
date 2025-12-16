// Test file with SQL injection vulnerability
async function getUser(userId: string) {
  const query = `SELECT * FROM users WHERE id = '${userId}'`;
  return db.execute(query);
}
