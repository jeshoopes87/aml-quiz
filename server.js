// Run locally: ADMIN_PASSWORD=... DATABASE_URL=... npm start
const app = require('./app');
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Quiz app on http://localhost:${PORT}/admin`));
