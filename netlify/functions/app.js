// Netlify runs the whole app as one serverless function (see netlify.toml).
const serverless = require('serverless-http');
const app = require('../../app');
exports.handler = serverless(app, { basePath: '/.netlify/functions/app' });
