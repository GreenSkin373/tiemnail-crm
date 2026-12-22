// Vercel serverless entry. Demo tạm: bật dữ liệu mẫu, DB nằm ở /tmp (tạm thời).
process.env.SEED_DEMO = process.env.SEED_DEMO || "true";
module.exports = require("../server.js");
