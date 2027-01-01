'use strict';

const mysql = require('mysql2/promise');

function envValue(name) {
  return String(process.env[name] || '').trim();
}

const rawPort = Number(envValue('DB_PORT'));
const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535
  ? rawPort
  : 0;

const pool = mysql.createPool({
  host: envValue('DB_HOST'),
  port,
  user: envValue('DB_USER'),
  password: process.env.DB_PASS || '',
  database: envValue('DB_NAME'),
  waitForConnections: true,
  connectionLimit: 15,
  queueLimit: 0,
  connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT || 4000),
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  charset: 'utf8mb4',
  timezone: '+07:00'
});

module.exports = pool;