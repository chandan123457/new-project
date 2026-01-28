const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production-2024';

// Helpful on hosted platforms (Render/Railway/etc.) where TLS terminates upstream.
app.set('trust proxy', true);

function getPublicBaseUrl(req) {
    const configured = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    if (configured) return configured;

    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const proto = forwardedProto || req.protocol || 'http';
    const host = forwardedHost || (typeof req.get === 'function' ? req.get('host') : '');
    if (!host) return '';
    return `${proto}://${host}`;
}

function buildProductUrl(req, codeValue) {
    const base = getPublicBaseUrl(req);
    if (!base) return '';
    const code = String(codeValue || '').trim();
    if (!code) return '';
    return `${base}/product/${encodeURIComponent(code)}`;
}

function extractCodeFromScanInput(input) {
    const raw = String(input || '').trim();
    if (!raw) return '';

    // If scanner reads a full URL, extract the /product/<code> segment.
    try {
        const u = new URL(raw);
        const m = String(u.pathname || '').match(/\/product\/(.+)$/i);
        if (m && m[1]) return decodeURIComponent(m[1].split('/')[0]);
    } catch {
        // Not a URL; fall through.
    }

    const match = raw.match(/\/product\/(.+)$/i);
    if (match && match[1]) return decodeURIComponent(match[1].split('/')[0]);
    return raw;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Check if DATABASE_URL is set
if (!process.env.DATABASE_URL) {
    console.error('❌ ERROR: DATABASE_URL environment variable is not set!');
    console.error('⚠️  Please check your .env file or environment configuration');
}

// Middleware
app.use(cors());
app.use(express.json());

// Best-effort guard: block User History page for non-Inspector roles.
// Note: User Login stores tokens in localStorage, which isn't available to the server.
// To hard-block most direct URL access, we also set a non-HttpOnly cookie on user login.
const getCookieValue = (req, name) => {
    const cookieHeader = req.headers?.cookie;
    if (!cookieHeader) return '';
    const parts = cookieHeader.split(';').map(v => v.trim()).filter(Boolean);
    for (const part of parts) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const key = part.slice(0, eq).trim();
        if (key === name) return decodeURIComponent(part.slice(eq + 1));
    }
    return '';
};

app.use(async (req, res, next) => {
    try {
        const p = (req.path || '').toLowerCase();
        const isHistoryAsset = p === '/history' || p === '/history/' || p === '/history.html' || p === '/history.js' || p === '/history.css' || p.startsWith('/history/');
        if (!isHistoryAsset) return next();

        const token = getCookieValue(req, 'pragya_user_token');
        if (!token) return next(); // Client-side guard still runs via user-auth-check.js

        const decoded = jwt.verify(token, JWT_SECRET);
        const result = await pool.query('SELECT operator_type FROM users WHERE username = $1', [decoded.username]);
        const operatorType = (result.rows[0]?.operator_type || '').toString().trim().toLowerCase();
        const isInspector = operatorType === 'inspector' || operatorType === 'inspector operator';
        if (!isInspector) return res.status(404).send('Not found');
        return next();
    } catch (e) {
        return res.status(404).send('Not found');
    }
});

// Serve static files from the app directory
// In development: serves from current directory
// In production (Electron): serves from app.asar or resources/app
app.use(express.static(path.join(__dirname)));
app.use('/assets', express.static(path.join(__dirname, 'assets')));

// Vendor assets (kept minimal on purpose)
app.get('/vendor/jsbarcode/JsBarcode.all.min.js', (req, res) => {
    res.sendFile(path.join(__dirname, 'node_modules', 'jsbarcode', 'dist', 'JsBarcode.all.min.js'), (err) => {
        if (err) {
            res.status(404).send('Not found');
        }
    });
});

// ========================================
// POSTGRESQL CONNECTION WITH ERROR HANDLING
// ========================================

// Enhanced PostgreSQL Connection Pool with Neon-optimized settings
const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://neondb_owner:npg_LyCIpou3kVY4@ep-snowy-rain-a4pklnlx-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
    ssl: {
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined
    },
    // Optimized pool settings for Neon's serverless architecture
    max: 10, // Reduced from 20 - Neon works better with fewer connections
    min: 0, // Set to 0 - let pool create connections on demand
    connectionTimeoutMillis: 30000,
    idleTimeoutMillis: 30000, // Reduced to 30s - release idle connections faster
    query_timeout: 30000,
    statement_timeout: 30000,
    // Critical: Neon closes idle connections, so we need to handle this
    allowExitOnIdle: false, // Keep pool alive even with no connections
    // Keep-alive settings
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    application_name: 'pragya_refrigeration_app'
});

// ========================================
// GLOBAL ERROR HANDLERS FOR POOL (NEON-OPTIMIZED)
// ========================================

// Track connection errors to avoid log spam
let lastErrorTime = 0;
let errorCount = 0;

// Handle pool errors (CRITICAL - prevents app crashes)
pool.on('error', (err, client) => {
    const now = Date.now();
    
    // Throttle error logging (max once per 5 seconds)
    if (now - lastErrorTime > 5000) {
        console.error('❌ Unexpected error on idle PostgreSQL client:', err.message);
        console.error('   Error code:', err.code);
        console.error('   Connection terminated by Neon - this is normal for idle connections');
        console.error('   ✅ Pool will automatically create new connections as needed');
        lastErrorTime = now;
        errorCount = 0;
    } else {
        errorCount++;
    }
    
    // If client exists, remove error listeners to prevent memory leaks
    if (client) {
        client.removeAllListeners('error');
    }
    
    // Don't exit - pool handles reconnection automatically
});

// Handle client connection events
pool.on('connect', (client) => {
    const clientId = Math.random().toString(36).substring(7);
    console.log(`🔗 New database client connected (ID: ${clientId})`);
    
    // Set up error handler for this specific client
    client.on('error', (err) => {
        // Silently handle client errors - they're already caught by pool error handler
        // Only log if it's not the typical "Connection terminated unexpectedly"
        if (err.message !== 'Connection terminated unexpectedly') {
            console.error(`❌ Client ${clientId} error:`, err.message);
        }
    });
    
    // Clean up on client end
    client.on('end', () => {
        client.removeAllListeners('error');
    });
});

// Handle pool removal events
pool.on('remove', (client) => {
    // This is normal - connections are removed when idle or errored
    // No need to log every removal as it creates noise
});

console.log('📊 Database Configuration:');
console.log('   Connection:', process.env.DATABASE_URL ? '✅ Using DATABASE_URL from .env' : '⚠️  Using fallback connection string');
console.log('   Pool Max:', pool.options.max);
console.log('   Pool Min:', pool.options.min || 0);
console.log('   Connection Timeout:', pool.options.connectionTimeoutMillis + 'ms');
console.log('   Idle Timeout:', pool.options.idleTimeoutMillis + 'ms');
console.log('   🔄 Pool Mode: Dynamic (creates connections on demand)');
console.log('   ✅ Neon-optimized: Handles idle connection termination automatically');

// ========================================
// CONNECTION TEST WITH RETRY LOGIC (NEON-OPTIMIZED)
// ========================================

const testConnection = async (retries = 5) => {
    for (let i = 0; i < retries; i++) {
        let client;
        try {
            client = await pool.connect();
            const result = await client.query('SELECT NOW(), current_database(), version()');
            console.log('✅ Successfully connected to PostgreSQL (Neon)');
            console.log('   Database:', result.rows[0].current_database);
            console.log('   Server Time:', result.rows[0].now);
            client.release();
            return true;
        } catch (err) {
            // Release client if we got one
            if (client) {
                try {
                    client.release(true);
                } catch (e) {
                    // Ignore
                }
            }
            
            console.error(`❌ Connection attempt ${i + 1}/${retries} failed:`, err.message);
            console.error('   Error code:', err.code);
            
            if (i < retries - 1) {
                const waitTime = Math.min(2000 * (i + 1), 10000); // Exponential backoff
                console.log(`⏳ Retrying in ${waitTime / 1000} seconds...`);
                await new Promise(resolve => setTimeout(resolve, waitTime));
            }
        }
    }
    console.error('❌ Could not connect to PostgreSQL after multiple attempts');
    console.error('⚠️  Server will continue, but database operations may fail');
    console.error('   Please check your DATABASE_URL and network connection');
    return false;
};

// Test connection on startup
testConnection().catch(err => {
    console.error('❌ Fatal database connection error:', err.message);
});

// ========================================
// GRACEFUL SHUTDOWN HANDLER
// ========================================

process.on('SIGINT', async () => {
    console.log('\n⏹️  SIGINT signal received: closing HTTP server');
    try {
        await pool.end();
        console.log('💾 Database connection pool closed');
        process.exit(0);
    } catch (err) {
        console.error('❌ Error closing database pool:', err.message);
        process.exit(1);
    }
});

process.on('SIGTERM', async () => {
    console.log('\n⏹️  SIGTERM signal received: closing HTTP server');
    try {
        await pool.end();
        console.log('💾 Database connection pool closed');
        process.exit(0);
    } catch (err) {
        console.error('❌ Error closing database pool:', err.message);
        process.exit(1);
    }
});

// ========================================
// PERIODIC CONNECTION HEALTH CHECK (NEON-OPTIMIZED)
// ========================================

// Health check to ensure pool stays responsive
// This helps detect and recover from connection issues proactively
let healthCheckInterval;

const startHealthCheck = () => {
    // Run health check every 5 minutes
    healthCheckInterval = setInterval(async () => {
        try {
            const client = await pool.connect();
            await client.query('SELECT 1');
            client.release();
            // Silent success - only log failures
        } catch (err) {
            console.error('⚠️  Health check failed:', err.message);
            console.log('   Pool will automatically recover on next query');
        }
    }, 5 * 60 * 1000); // 5 minutes
};

// Clear health check on shutdown
process.on('beforeExit', () => {
    if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
    }
});

// ========================================
// QUERY WRAPPER WITH AUTOMATIC RETRY (NEON-OPTIMIZED)
// ========================================

async function safeQuery(queryText, params, retries = 3) {
    for (let i = 0; i < retries; i++) {
        let client;
        try {
            // Get a fresh client from the pool for each attempt
            client = await pool.connect();
            
            // Execute the query
            const result = await client.query(queryText, params);
            
            // Release client back to pool
            client.release();
            
            return result;
        } catch (err) {
            // Release client if we got one
            if (client) {
                try {
                    client.release(true); // Release with error flag
                } catch (releaseErr) {
                    // Ignore release errors
                }
            }
            
            // Check if it's a connection error that should be retried
            const isConnectionError = 
                err.code === 'ECONNRESET' || 
                err.code === 'ETIMEDOUT' || 
                err.code === 'ENOTFOUND' ||
                err.code === 'ECONNREFUSED' ||
                err.message.includes('Connection terminated') ||
                err.message.includes('Connection closed') ||
                err.message.includes('server closed the connection');
            
            if (isConnectionError && i < retries - 1) {
                // Connection error - wait and retry
                const waitTime = Math.min(1000 * (i + 1), 3000); // Exponential backoff
                console.log(`   ⚠️  Connection error: ${err.message}`);
                console.log(`   🔄 Retrying query in ${waitTime}ms (attempt ${i + 2}/${retries})...`);
                await new Promise(resolve => setTimeout(resolve, waitTime));
                continue;
            }
            
            // Not a connection error, or out of retries
            if (i === retries - 1) {
                console.error(`❌ Query failed after ${retries} attempts:`, err.message);
            }
            throw err;
        }
    }
}

// ========================================
// SERIAL SCAN RECORDS (Product Details Lookup)
// ========================================

let serialScanRecordsTableReady = false;
async function ensureSerialScanRecordsTable() {
    if (serialScanRecordsTableReady) return;

    await safeQuery(`
        CREATE TABLE IF NOT EXISTS serial_scan_records (
            id SERIAL PRIMARY KEY,
            operator_code VARCHAR(100) NOT NULL,
            serial_number VARCHAR(100),
            model_number VARCHAR(100),
            manufacturing_date DATE,
            order_id VARCHAR(100),
            unit_type VARCHAR(50),
            certified_by VARCHAR(200),
            certification_status VARCHAR(50),
            approved_at TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    `);

    // Required for ON CONFLICT (operator_code)
    await safeQuery('CREATE UNIQUE INDEX IF NOT EXISTS serial_scan_records_operator_code_uq ON serial_scan_records (operator_code)');

    serialScanRecordsTableReady = true;
}

async function upsertSerialScanRecord({
    operatorCode,
    serialNumber,
    modelNumber,
    manufacturingDate,
    orderId,
    unitType,
    certifiedBy,
    certificationStatus,
    approvedAt
}) {
    const operator_code = String(operatorCode || '').trim();
    if (!operator_code) return null;

    await ensureSerialScanRecordsTable();

    const query = `
        INSERT INTO serial_scan_records (
            operator_code,
            serial_number,
            model_number,
            manufacturing_date,
            order_id,
            unit_type,
            certified_by,
            certification_status,
            approved_at,
            updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CURRENT_TIMESTAMP)
        ON CONFLICT (operator_code) DO UPDATE SET
            serial_number = EXCLUDED.serial_number,
            model_number = EXCLUDED.model_number,
            manufacturing_date = EXCLUDED.manufacturing_date,
            order_id = EXCLUDED.order_id,
            unit_type = EXCLUDED.unit_type,
            certified_by = EXCLUDED.certified_by,
            certification_status = EXCLUDED.certification_status,
            approved_at = EXCLUDED.approved_at,
            updated_at = CURRENT_TIMESTAMP
        RETURNING *
    `;

    const params = [
        operator_code,
        serialNumber ? String(serialNumber).trim() : null,
        modelNumber ? String(modelNumber).trim() : null,
        manufacturingDate || null,
        orderId ? String(orderId).trim() : null,
        unitType ? String(unitType).trim() : null,
        certifiedBy ? String(certifiedBy).trim() : null,
        certificationStatus ? String(certificationStatus).trim() : null,
        approvedAt || null
    ];

    const result = await safeQuery(query, params);
    return result?.rows?.[0] || null;
}

async function lookupOperatorCodeDetailsFromApprovals(operatorCode) {
    const code = String(operatorCode || '').trim();
    if (!code) return null;

    // Prefer final stage (Packer).
    const packerQuery = `
        SELECT
            p.id,
            p.username,
            p.model_number,
            p.order_id,
            p.date_manufacture,
            p.status as approval_status,
            p.unit_type,
            p.operator_no,
            p.packing_type,
            p.approved_at,
            elem->>'code' as operator_code,
            elem->>'status' as code_status
        FROM packer_approval_records p
        CROSS JOIN LATERAL jsonb_array_elements(p.packer_codes) AS elem
        WHERE LOWER(TRIM(elem->>'code')) = LOWER($1)
        ORDER BY p.created_at DESC
        LIMIT 1
    `;

    try {
        const packerResult = await safeQuery(packerQuery, [code]);
        if (packerResult.rows.length > 0) {
            const r = packerResult.rows[0];
            return {
                operatorCode: r.operator_code,
                modelNumber: r.model_number,
                orderId: r.order_id,
                manufacturingDate: r.date_manufacture,
                unitType: r.unit_type,
                certificationStatus: r.code_status || r.approval_status || 'approved',
                certifiedBy: r.username || r.operator_no || 'Packer',
                approvedAt: r.approved_at,
                operatorNo: r.operator_no,
                operatorType: 'Packer'
            };
        }
    } catch (e) {
        if (e?.code !== '42P01') {
            console.warn('Packer lookup failed:', e.message);
        }
    }

    const approvalTables = [
        { table: 'leak_testing_approval_records', column: 'leak_testing_codes', operatorType: 'Leak Testing' },
        { table: 'brazer_approval_records', column: 'brazer_codes', operatorType: 'Brazer' },
        { table: 'expansion_approval_records', column: 'expansion_codes', operatorType: 'Expansion' },
        { table: 'lacing_approval_records', column: 'lacing_codes', operatorType: 'Lacing' },
        { table: 'hpb_approval_records', column: 'hpb_codes', operatorType: 'HPB' },
        { table: 'fp_approval_records', column: 'fp_codes', operatorType: 'FP' }
    ];

    for (const { table, column, operatorType } of approvalTables) {
        try {
            const query = `
                SELECT
                    r.id,
                    r.username,
                    r.model_number,
                    r.order_id,
                    r.date_manufacture,
                    r.status as approval_status,
                    r.unit_type,
                    r.operator_no,
                    r.approved_at,
                    elem->>'code' as operator_code,
                    elem->>'status' as code_status
                FROM ${table} r
                CROSS JOIN LATERAL jsonb_array_elements(r.${column}) AS elem
                WHERE LOWER(TRIM(elem->>'code')) = LOWER($1)
                ORDER BY r.created_at DESC
                LIMIT 1
            `;

            const result = await safeQuery(query, [code]);
            if (result.rows.length > 0) {
                const r = result.rows[0];
                return {
                    operatorCode: r.operator_code,
                    modelNumber: r.model_number,
                    orderId: r.order_id,
                    manufacturingDate: r.date_manufacture,
                    unitType: r.unit_type,
                    certificationStatus: r.code_status || r.approval_status || 'approved',
                    certifiedBy: r.username || r.operator_no || operatorType,
                    approvedAt: r.approved_at,
                    operatorNo: r.operator_no,
                    operatorType
                };
            }
        } catch (e) {
            if (e?.code !== '42P01') {
                console.warn(`Lookup failed for ${table}:`, e.message);
            }
        }
    }

    return null;
}

function renderProductDetailsPage({
    operatorCode,
    modelNumber,
    manufacturingDate,
    orderId,
    certifiedBy,
    certificationStatus,
    unitType,
    approvedAt
}) {
    const status = String(certificationStatus || '').toLowerCase().trim() || 'approved';
    const isRejected = status === 'rejected';
    const badgeText = isRejected ? 'REJECTED' : 'APPROVED';
    const badgeBg = isRejected ? '#fee2e2' : '#dcfce7';
    const badgeFg = isRejected ? '#991b1b' : '#166534';

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Product Details - ${escapeHtml(operatorCode)}</title>
  <style>
    :root { --bg:#0b1220; --card:#0f172a; --muted:#94a3b8; --text:#e2e8f0; --border: rgba(148,163,184,.2); }
    body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; background: radial-gradient(1200px 800px at 20% 10%, #1f2a44, var(--bg)); color: var(--text); }
    .wrap { max-width: 860px; margin: 0 auto; padding: 32px 16px; }
    .card { background: rgba(15,23,42,.9); border: 1px solid var(--border); border-radius: 14px; padding: 18px 18px 6px; box-shadow: 0 18px 45px rgba(0,0,0,.35); }
    .top { display:flex; justify-content: space-between; gap: 12px; align-items: flex-start; flex-wrap: wrap; }
    h1 { font-size: 20px; margin: 0 0 6px; }
    .muted { color: var(--muted); font-size: 13px; }
    .badge { display:inline-block; padding: 6px 10px; border-radius: 999px; font-weight: 700; font-size: 12px; letter-spacing: .3px; background:${badgeBg}; color:${badgeFg}; }
    .grid { display:grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 14px; }
    .row { border-top: 1px solid var(--border); padding: 12px 0; }
    .k { color: var(--muted); font-size: 12px; margin-bottom: 4px; }
    .v { font-size: 16px; font-weight: 650; word-break: break-word; }
    .footer { margin-top: 14px; color: var(--muted); font-size: 12px; }
    @media (max-width: 640px){ .grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="top">
        <div>
          <h1>Product Details</h1>
          <div class="muted">Operator Code: <strong>${escapeHtml(operatorCode || '-')}</strong></div>
          ${unitType ? `<div class="muted">Unit Type: <strong>${escapeHtml(unitType)}</strong></div>` : ''}
        </div>
        <div class="badge">${badgeText}</div>
      </div>

      <div class="grid">
        <div class="row">
          <div class="k">Model Number</div>
          <div class="v">${escapeHtml(modelNumber || '-')}</div>
        </div>
        <div class="row">
          <div class="k">Order ID</div>
          <div class="v">${escapeHtml(orderId || '-')}</div>
        </div>
        <div class="row">
          <div class="k">Date of Manufacturing</div>
          <div class="v">${escapeHtml(manufacturingDate || '-')}</div>
        </div>
        <div class="row">
          <div class="k">Certified / Approved By</div>
          <div class="v">${escapeHtml(certifiedBy || '-')}</div>
        </div>
      </div>

      <div class="footer">
        ${approvedAt ? `Approved At: ${escapeHtml(approvedAt)}` : ''}
      </div>
    </div>
  </div>
</body>
</html>`;
}

// ========================================
// REJECTED OPERATOR CODES INDEX (ADMIN DASHBOARD)
// ========================================

let rejectedOperatorCodesTableReady = false;

async function ensureRejectedOperatorCodesTable() {
    if (rejectedOperatorCodesTableReady) return;

    await safeQuery(`
        CREATE TABLE IF NOT EXISTS rejected_operator_codes (
            id SERIAL PRIMARY KEY,
            approval_type VARCHAR(50) NOT NULL,
            approval_id INTEGER NOT NULL,
            code VARCHAR(255) NOT NULL,
            unit_type VARCHAR(50),
            order_id VARCHAR(100),
            model_number VARCHAR(100),
            username VARCHAR(100),
            operator_no VARCHAR(100),
            status_updated_at TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (approval_type, approval_id, code)
        );
    `);

    await safeQuery('CREATE INDEX IF NOT EXISTS idx_rejected_operator_codes_status_updated_at ON rejected_operator_codes(status_updated_at DESC)');
    await safeQuery('CREATE INDEX IF NOT EXISTS idx_rejected_operator_codes_order_id ON rejected_operator_codes(order_id)');
    await safeQuery('CREATE INDEX IF NOT EXISTS idx_rejected_operator_codes_unit_type ON rejected_operator_codes(unit_type)');
    await safeQuery('CREATE INDEX IF NOT EXISTS idx_rejected_operator_codes_approval_type ON rejected_operator_codes(approval_type)');

    rejectedOperatorCodesTableReady = true;
}

async function upsertRejectedOperatorCodeRow({ approvalType, approvalId, code, meta, statusUpdatedAt }) {
    await ensureRejectedOperatorCodesTable();
    const trimmedCode = String(code || '').trim();
    if (!trimmedCode) return;

    await safeQuery(
        `
            INSERT INTO rejected_operator_codes (
                approval_type, approval_id, code,
                unit_type, order_id, model_number, username, operator_no,
                status_updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            ON CONFLICT (approval_type, approval_id, code)
            DO UPDATE SET
                unit_type = EXCLUDED.unit_type,
                order_id = EXCLUDED.order_id,
                model_number = EXCLUDED.model_number,
                username = EXCLUDED.username,
                operator_no = EXCLUDED.operator_no,
                status_updated_at = EXCLUDED.status_updated_at
        `,
        [
            String(approvalType || '').toLowerCase().trim(),
            Number(approvalId),
            trimmedCode,
            meta?.unit_type ?? null,
            meta?.order_id ?? null,
            meta?.model_number ?? null,
            meta?.username ?? null,
            meta?.operator_no ?? null,
            statusUpdatedAt ? new Date(statusUpdatedAt) : null
        ]
    );
}

async function deleteRejectedOperatorCodeRow({ approvalType, approvalId, code }) {
    await ensureRejectedOperatorCodesTable();
    const trimmedCode = String(code || '').trim();
    if (!trimmedCode) return;

    await safeQuery(
        `DELETE FROM rejected_operator_codes WHERE approval_type = $1 AND approval_id = $2 AND code = $3`,
        [String(approvalType || '').toLowerCase().trim(), Number(approvalId), trimmedCode]
    );
}

async function syncRejectedOperatorCodesIndex({ approvalType, approvalId, meta, updates }) {
    if (!Array.isArray(updates) || updates.length === 0) return;
    for (const u of updates) {
        const normalizedStatus = String(u?.status || '').toLowerCase().trim();
        if (normalizedStatus === 'rejected') {
            await upsertRejectedOperatorCodeRow({
                approvalType,
                approvalId,
                code: u.code,
                meta,
                statusUpdatedAt: u.statusUpdatedAt
            });
        } else if (normalizedStatus === 'approved') {
            await deleteRejectedOperatorCodeRow({ approvalType, approvalId, code: u.code });
        }
    }
}

let rejectedCodesBackfillAttempted = false;

async function backfillRejectedOperatorCodesIndexIfEmpty() {
    if (rejectedCodesBackfillAttempted) return;
    rejectedCodesBackfillAttempted = true;

    await ensureRejectedOperatorCodesTable();

    try {
        const countResult = await pool.query('SELECT COUNT(*) FROM rejected_operator_codes');
        const existingCount = parseInt(countResult.rows?.[0]?.count || '0', 10);
        if (existingCount > 0) return;
    } catch {
        // If count fails, skip backfill.
        return;
    }

    const sources = [
        { approvalType: 'fp', table: 'fp_approval_records', column: 'fp_codes' },
        { approvalType: 'hpb', table: 'hpb_approval_records', column: 'hpb_codes' },
        { approvalType: 'lacing', table: 'lacing_approval_records', column: 'lacing_codes' },
        { approvalType: 'expansion', table: 'expansion_approval_records', column: 'expansion_codes' },
        { approvalType: 'brazer', table: 'brazer_approval_records', column: 'brazer_codes' },
        { approvalType: 'leak_testing', table: 'leak_testing_approval_records', column: 'leak_testing_codes' },
        { approvalType: 'packer', table: 'packer_approval_records', column: 'packer_codes' }
    ];

    for (const src of sources) {
        try {
            const q = `
                INSERT INTO rejected_operator_codes (
                    approval_type, approval_id, code,
                    unit_type, order_id, model_number, username, operator_no,
                    status_updated_at
                )
                SELECT
                    $1::varchar AS approval_type,
                    t.id AS approval_id,
                    NULLIF(TRIM(COALESCE(elem->>'code','')), '') AS code,
                    t.unit_type,
                    t.order_id,
                    t.model_number,
                    t.username,
                    t.operator_no,
                    NULLIF(elem->>'statusUpdatedAt', '')::timestamp AS status_updated_at
                FROM ${src.table} t
                CROSS JOIN LATERAL jsonb_array_elements(t.${src.column}) AS elem
                WHERE (elem->>'status') = 'rejected'
                  AND NULLIF(TRIM(COALESCE(elem->>'code','')), '') IS NOT NULL
                ON CONFLICT (approval_type, approval_id, code)
                DO UPDATE SET
                    unit_type = EXCLUDED.unit_type,
                    order_id = EXCLUDED.order_id,
                    model_number = EXCLUDED.model_number,
                    username = EXCLUDED.username,
                    operator_no = EXCLUDED.operator_no,
                    status_updated_at = EXCLUDED.status_updated_at
            `;
            await safeQuery(q, [src.approvalType]);
        } catch (err) {
            // Older DBs may not have the expected table/column; skip quietly.
            console.warn(`Rejected codes backfill skipped for ${src.table}.${src.column}:`, err.message);
        }
    }
}

// Initialize database tables
// ========================================
// DATABASE INITIALIZATION WITH ERROR HANDLING
// ========================================

const initDatabase = async () => {
    try {
        console.log('🔄 Initializing database...');
        
        // Test connection first with retry
        let connected = false;
        for (let i = 0; i < 3; i++) {
            try {
                await pool.query('SELECT NOW()');
                console.log('✅ Database connection successful');
                connected = true;
                break;
            } catch (err) {
                console.error(`❌ Database test query failed (attempt ${i + 1}/3):`, err.message);
                if (i < 2) {
                    await new Promise(resolve => setTimeout(resolve, 2000));
                }
            }
        }
        
        if (!connected) {
            throw new Error('Could not establish database connection after 3 attempts');
        }
        
        // Create users table
        const createUsersTableQuery = `
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL UNIQUE,
                password VARCHAR(255) NOT NULL,
                operator_type VARCHAR(100) NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        
        await safeQuery(createUsersTableQuery);
        console.log('✅ Users table is ready');

        // Migration: add operator fields to existing databases (if created before these columns existed)
        // Keep columns nullable during migration if existing rows are present; API enforces required fields for new users.
        await safeQuery('ALTER TABLE users ADD COLUMN IF NOT EXISTS operator_type VARCHAR(100)');
        await safeQuery('ALTER TABLE users ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');

        try {
            const nullCount = await pool.query(
                'SELECT COUNT(*)::int AS cnt FROM users WHERE operator_type IS NULL OR operator_no IS NULL'
            );
            const hasNulls = (nullCount.rows[0]?.cnt || 0) > 0;
            if (!hasNulls) {
                await safeQuery('ALTER TABLE users ALTER COLUMN operator_type SET NOT NULL');
                await safeQuery('ALTER TABLE users ALTER COLUMN operator_no SET NOT NULL');
            }
        } catch (err) {
            console.warn('⚠️  Could not finalize NOT NULL constraints for users.operator_*:', err.message);
        }
        
        // Create admins table
        const createAdminsTableQuery = `
            CREATE TABLE IF NOT EXISTS admins (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL UNIQUE,
                password VARCHAR(255) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        
        await safeQuery(createAdminsTableQuery);
        console.log('✅ Admins table is ready');
        
        // Create heat_exchanger_entries table (without foreign key constraint)
        const createHeatExchangerTableQuery = `
            CREATE TABLE IF NOT EXISTS heat_exchanger_entries (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                fp_operator VARCHAR(100) NOT NULL,
                lacing_operator VARCHAR(100) NOT NULL,
                expansion_operator VARCHAR(100) NOT NULL,
                packer VARCHAR(100) NOT NULL,
                rm_details VARCHAR(255) NOT NULL,
                packing_type VARCHAR(100) NOT NULL,
                inspection_done_by VARCHAR(255),
                brazer_name VARCHAR(100) NOT NULL,
                leak_test_operator VARCHAR(100) NOT NULL,
                serial_number VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        
        await safeQuery(createHeatExchangerTableQuery);
        console.log('✅ Heat Exchanger Entries table is ready');

        // Migration: new unified fields (Order ID + updated Attributes)
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS order_id VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS rm_aluminium_details VARCHAR(255)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS fp_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS rm_copper_details VARCHAR(255)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS hpb_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS product_count INTEGER');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS lacing_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS expansion_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS leak_testing_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS packer_name VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS pid_stage VARCHAR(100)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS pid_stage_packing VARCHAR(100)');

        // Migration: Serial range support
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS serial_end_number VARCHAR(50)');
        await safeQuery('ALTER TABLE heat_exchanger_entries ADD COLUMN IF NOT EXISTS serial_range VARCHAR(120)');
        
        // Create condensing_unit_entries table
        const createCondensingUnitTableQuery = `
            CREATE TABLE IF NOT EXISTS condensing_unit_entries (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                electrical_activity VARCHAR(100) NOT NULL,
                leak_testing VARCHAR(100) NOT NULL,
                fan_run_test VARCHAR(100) NOT NULL,
                inspected_by VARCHAR(255) NOT NULL,
                packed_verified_by VARCHAR(255) NOT NULL,
                serial_number VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        
        await safeQuery(createCondensingUnitTableQuery);
        console.log('✅ Condensing Unit Entries table is ready');

        // Migration: allow old fields to be nullable (UI has moved to the new unified Attributes)
        await safeQuery('ALTER TABLE condensing_unit_entries ALTER COLUMN electrical_activity DROP NOT NULL');
        await safeQuery('ALTER TABLE condensing_unit_entries ALTER COLUMN leak_testing DROP NOT NULL');
        await safeQuery('ALTER TABLE condensing_unit_entries ALTER COLUMN fan_run_test DROP NOT NULL');
        await safeQuery('ALTER TABLE condensing_unit_entries ALTER COLUMN inspected_by DROP NOT NULL');
        await safeQuery('ALTER TABLE condensing_unit_entries ALTER COLUMN packed_verified_by DROP NOT NULL');

        // Migration: new unified fields (Order ID + updated Attributes)
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS order_id VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS rm_aluminium_details VARCHAR(255)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS fp_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS rm_copper_details VARCHAR(255)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS hpb_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS product_count INTEGER');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS lacing_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS expansion_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS brazer_name VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS leak_testing_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS packing_type VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS packer_name VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS pid_stage VARCHAR(100)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS pid_stage_packing VARCHAR(100)');

        // Migration: Serial range support
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS serial_end_number VARCHAR(50)');
        await safeQuery('ALTER TABLE condensing_unit_entries ADD COLUMN IF NOT EXISTS serial_range VARCHAR(120)');
        
        // Create evaporator_unit_entries table
        const createEvaporatorUnitTableQuery = `
            CREATE TABLE IF NOT EXISTS evaporator_unit_entries (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                sheet_metal_assembly VARCHAR(100) NOT NULL,
                electrical_connection VARCHAR(100) NOT NULL,
                heater_assembly VARCHAR(100) NOT NULL,
                run_test_certified VARCHAR(100) NOT NULL,
                packed_verified_by VARCHAR(255) NOT NULL,
                serial_number VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        
        await safeQuery(createEvaporatorUnitTableQuery);
        console.log('✅ Evaporator Unit Entries table is ready');

        // Migration: allow old fields to be nullable (UI has moved to the new unified Attributes)
        await safeQuery('ALTER TABLE evaporator_unit_entries ALTER COLUMN sheet_metal_assembly DROP NOT NULL');
        await safeQuery('ALTER TABLE evaporator_unit_entries ALTER COLUMN electrical_connection DROP NOT NULL');
        await safeQuery('ALTER TABLE evaporator_unit_entries ALTER COLUMN heater_assembly DROP NOT NULL');
        await safeQuery('ALTER TABLE evaporator_unit_entries ALTER COLUMN run_test_certified DROP NOT NULL');
        await safeQuery('ALTER TABLE evaporator_unit_entries ALTER COLUMN packed_verified_by DROP NOT NULL');

        // Migration: new unified fields (Order ID + updated Attributes)
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS order_id VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS rm_aluminium_details VARCHAR(255)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS fp_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS rm_copper_details VARCHAR(255)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS hpb_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS product_count INTEGER');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS lacing_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS expansion_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS brazer_name VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS leak_testing_operator_code VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS packing_type VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS packer_name VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS pid_stage VARCHAR(100)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS pid_stage_packing VARCHAR(100)');

        // Migration: Serial range support
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS serial_end_number VARCHAR(50)');
        await safeQuery('ALTER TABLE evaporator_unit_entries ADD COLUMN IF NOT EXISTS serial_range VARCHAR(120)');
        
        // Create model_numbers table
        const createModelNumbersTableQuery = `
            CREATE TABLE IF NOT EXISTS model_numbers (
                id SERIAL PRIMARY KEY,
                model_number VARCHAR(100) NOT NULL UNIQUE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        
        await safeQuery(createModelNumbersTableQuery);
        console.log('✅ Model Numbers table is ready');

        // Migration: updated_at support (used by PUT /api/model-numbers/:id)
        await safeQuery('ALTER TABLE model_numbers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP');

        // Create inspector_pid_stage_records table (Inspector PID stage tracking)
        const createInspectorPidStageTableQuery = `
            CREATE TABLE IF NOT EXISTS inspector_pid_stage_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                pid_stage_packing VARCHAR(100) NOT NULL,
                status VARCHAR(50) NOT NULL,
                serial_number VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        await safeQuery(createInspectorPidStageTableQuery);
        await safeQuery('ALTER TABLE inspector_pid_stage_records ADD COLUMN IF NOT EXISTS serial_number VARCHAR(50)');
        console.log('✅ Inspector PID Stage Records table is ready');
        
        // Add inspection_done_by column if it doesn't exist (for existing databases)
        try {
            await safeQuery(`
                ALTER TABLE heat_exchanger_entries 
                ADD COLUMN IF NOT EXISTS inspection_done_by VARCHAR(255);
            `);
            console.log('✅ inspection_done_by column added/verified');
        } catch (error) {
            console.log('ℹ️ Column inspection_done_by already exists or error:', error.message);
        }
        
        // Drop foreign key constraint if it exists
        try {
            await safeQuery(`
                ALTER TABLE heat_exchanger_entries 
                DROP CONSTRAINT IF EXISTS heat_exchanger_entries_username_fkey;
            `);
            console.log('✅ Foreign key constraint removed (if existed)');
        } catch (error) {
            console.log('ℹ️ No foreign key constraint to remove');
        }
        
        // Create indexes for better query performance
        try {
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_username ON heat_exchanger_entries(username);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_model_number ON heat_exchanger_entries(model_number);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_created_at ON heat_exchanger_entries(created_at DESC);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_serial_number ON heat_exchanger_entries(serial_number);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_cu_username ON condensing_unit_entries(username);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_cu_model_number ON condensing_unit_entries(model_number);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_cu_created_at ON condensing_unit_entries(created_at DESC);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_cu_serial_number ON condensing_unit_entries(serial_number);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_eu_username ON evaporator_unit_entries(username);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_eu_model_number ON evaporator_unit_entries(model_number);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_eu_created_at ON evaporator_unit_entries(created_at DESC);
            `);
            await safeQuery(`
                CREATE INDEX IF NOT EXISTS idx_eu_serial_number ON evaporator_unit_entries(serial_number);
            `);
            console.log('✅ Database indexes created/verified for performance optimization');
        } catch (error) {
            console.log('ℹ️ Indexes already exist or error:', error.message);
        }

        // ========================================
        // CREATE OPERATOR CODE GENERATION STATE TABLE (CUMULATIVE TRACKING)
        // ========================================
        console.log('📋 Creating operator code generation state table...');
        
        await safeQuery(`
            CREATE TABLE IF NOT EXISTS operator_code_generation_state (
                role_key VARCHAR(50) PRIMARY KEY,
                last_generated_number INTEGER NOT NULL DEFAULT 0,
                start_number INTEGER,
                end_number INTEGER,
                quantity INTEGER,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('✅ Operator Code Generation State table is ready');

        // v2: per-role + per-operatorNo + per-month/year counters (resets each month/year)
        await safeQuery(`
            CREATE TABLE IF NOT EXISTS operator_code_generation_state_v2 (
                role_key VARCHAR(50) NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                period_key VARCHAR(20) NOT NULL,
                last_generated_number INTEGER NOT NULL DEFAULT 0,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (role_key, operator_no, period_key)
            );
        `);
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_operator_code_state_v2_period ON operator_code_generation_state_v2(period_key)');
        console.log('✅ Operator Code Generation State v2 table is ready');

        // v3: module/unit-type isolated counters (prevents cross-module FP leakage)
        await safeQuery(`
            CREATE TABLE IF NOT EXISTS operator_code_generation_state_v3 (
                unit_type VARCHAR(50) NOT NULL,
                role_key VARCHAR(50) NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                period_key VARCHAR(20) NOT NULL,
                last_generated_number INTEGER NOT NULL DEFAULT 0,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (unit_type, role_key, operator_no, period_key)
            );
        `);
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_operator_code_state_v3_period ON operator_code_generation_state_v3(period_key)');
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_operator_code_state_v3_unit ON operator_code_generation_state_v3(unit_type)');
        console.log('✅ Operator Code Generation State v3 table is ready');
        
        // ========================================
        // CREATE WORKFLOW APPROVAL TABLES
        // ========================================
        console.log('📋 Creating workflow approval tables...');
        
        // FP Approval Records table
        await safeQuery(`
            CREATE TABLE IF NOT EXISTS fp_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                operator_no VARCHAR(100),
                unit_type VARCHAR(50) DEFAULT 'heat-exchanger',
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                rm_aluminium_details VARCHAR(255),
                fp_operator_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('✅ FP Approval Records table is ready');
        
        // HPB Approval Records table
        await safeQuery(`
            CREATE TABLE IF NOT EXISTS hpb_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                fp_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                rm_copper_details VARCHAR(255) NOT NULL,
                hpb_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('✅ HPB Approval Records table is ready');
        
        // Lacing Approval Records table
        await safeQuery(`
            CREATE TABLE IF NOT EXISTS lacing_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                hpb_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                product_count INTEGER,
                lacing_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('✅ Lacing Approval Records table is ready');
        
        // Create indexes for workflow tables
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_fp_approval_order_id ON fp_approval_records(order_id)');
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_fp_approval_unit_type ON fp_approval_records(unit_type)');
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_hpb_approval_order_id ON hpb_approval_records(order_id)');
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_hpb_approval_unit_type ON hpb_approval_records(unit_type)');
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_lacing_approval_order_id ON lacing_approval_records(order_id)');
        await safeQuery('CREATE INDEX IF NOT EXISTS idx_lacing_approval_unit_type ON lacing_approval_records(unit_type)');
        console.log('✅ Workflow approval table indexes created');
        
        // Check if we have any users, if not, insert sample data
        // NOTE: Do not auto-insert sample users.
        // Users must be created by admin with operator_type/operator_no and securely hashed passwords.
        
        // Check if we have any admins, if not, create default admin
        const adminCountResult = await pool.query('SELECT COUNT(*) FROM admins');
        const adminCount = parseInt(adminCountResult.rows[0].count);
        
        if (adminCount === 0) {
            console.log('📝 Creating default admin account...');
            const hashedPassword = await bcrypt.hash('chandan123', 10);
            await pool.query(
                'INSERT INTO admins (username, password) VALUES ($1, $2)',
                ['chandan123', hashedPassword]
            );
            console.log('✅ Default admin created (username: chandan123, password: chandan123)');
        }
    } catch (error) {
        console.error('❌ Error initializing database:', error);
        console.error('   Error code:', error.code);
        console.error('   Error message:', error.message);
        console.error('⚠️  Database initialization failed, but server will continue');
        console.error('   Some features may not work correctly until database is accessible');
    }
};

// Initialize database with error handling
initDatabase().catch(err => {
    console.error('❌ Fatal error during database initialization:', err.message);
    console.error('   Server will continue, but database features may not work');
});

// ==================== AUTHENTICATION MIDDLEWARE ====================

// Middleware to verify JWT token
const verifyToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN
    
    if (!token) {
        return res.status(401).json({ success: false, message: 'Access token required' });
    }
    
    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(403).json({ success: false, message: 'Invalid or expired token' });
        }
        req.adminUsername = decoded.username;
        next();
    });
};

// Middleware to verify User JWT token
const verifyUserToken = async (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN
    
    if (!token) {
        return res.status(401).json({ success: false, message: 'Access token required' });
    }
    
    try {
        // Verify JWT token
        const decoded = jwt.verify(token, JWT_SECRET);
        
        // CRITICAL: Check if user still exists in database
        const result = await pool.query(
            'SELECT id, username FROM users WHERE username = $1',
            [decoded.username]
        );
        
        if (result.rows.length === 0) {
            // User was deleted - reject the request
            return res.status(403).json({ 
                success: false, 
                message: 'User account no longer exists',
                deleted: true
            });
        }
        
        req.user = {
            id: decoded.id,
            username: decoded.username,
            role: decoded.role
        };
        next();
    } catch (err) {
        return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }
};

// Middleware to verify Admin JWT token
const verifyAdminToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN
    
    if (!token) {
        return res.status(401).json({ success: false, message: 'Access token required' });
    }
    
    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(403).json({ success: false, message: 'Invalid or expired token' });
        }
        req.adminUsername = decoded.username;
        next();
    });
};

// ==================== AUTHENTICATION ROUTES ====================

// Admin Login
app.post('/api/auth/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        
        // Validate input
        if (!username || !password) {
            return res.status(400).json({
                success: false,
                message: 'Username and password are required'
            });
        }
        
        // Find admin by username
        const result = await pool.query(
            'SELECT * FROM admins WHERE username = $1',
            [username]
        );
        
        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: 'Invalid username or password'
            });
        }
        
        const admin = result.rows[0];
        
        // Compare password with hashed password
        const isPasswordValid = await bcrypt.compare(password, admin.password);
        
        if (!isPasswordValid) {
            return res.status(401).json({
                success: false,
                message: 'Invalid username or password'
            });
        }
        
        // Generate JWT token
        const token = jwt.sign(
            { id: admin.id, username: admin.username },
            JWT_SECRET,
            { expiresIn: '24h' }
        );
        
        res.json({
            success: true,
            token: token,
            username: admin.username,
            message: 'Login successful'
        });
        
    } catch (error) {
        console.error('Login error:', error);
        console.error('Error details:', {
            message: error.message,
            code: error.code,
            detail: error.detail
        });
        
        // Provide more specific error messages
        let errorMessage = 'Server error during login';
        if (error.code === 'ECONNREFUSED') {
            errorMessage = 'Database connection failed. Please check your database settings.';
        } else if (error.code === '42P01') {
            errorMessage = 'Database tables not initialized. Please restart the application.';
        } else if (error.message) {
            errorMessage = `Login error: ${error.message}`;
        }
        
        res.status(500).json({
            success: false,
            message: errorMessage,
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// Verify Admin Token
app.post('/api/auth/verify', verifyToken, (req, res) => {
    res.json({
        success: true,
        username: req.adminUsername,
        message: 'Token is valid'
    });
});

// User Login
app.post('/api/auth/user-login', async (req, res) => {
    try {
        const { username, password } = req.body;
        
        // Validate input
        if (!username || !password) {
            return res.status(400).json({
                success: false,
                message: 'Username and password are required'
            });
        }
        
        // Find user by username
        const result = await pool.query(
            'SELECT id, username, password, operator_type, operator_no FROM users WHERE username = $1',
            [username]
        );
        
        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: 'Invalid username or password'
            });
        }
        
        const user = result.rows[0];
        
        // Try bcrypt comparison first, then fallback to plaintext for backward compatibility.
        // If plaintext succeeds, immediately upgrade the stored password to bcrypt.
        let isPasswordValid = false;
        let usedPlaintextFallback = false;
        
        // First try bcrypt comparison
        try {
            isPasswordValid = await bcrypt.compare(password, user.password);
        } catch (error) {
            // If bcrypt fails, try plain text comparison
            console.log('Bcrypt comparison failed, trying plain text');
        }
        
        // If bcrypt failed, try plain text
        if (!isPasswordValid) {
            isPasswordValid = password === user.password;
            usedPlaintextFallback = isPasswordValid;
        }
        
        if (!isPasswordValid) {
            console.log(`❌ Login failed for user: ${username}`);
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }
        
        console.log(`✅ Login successful for user: ${username}`);

        // Upgrade plaintext password storage to bcrypt if needed
        if (usedPlaintextFallback) {
            try {
                const upgradedHash = await bcrypt.hash(password, 10);
                await pool.query('UPDATE users SET password = $1 WHERE id = $2', [upgradedHash, user.id]);
                console.log(`🔐 Upgraded plaintext password to bcrypt for user: ${username}`);
            } catch (upgradeErr) {
                console.warn('⚠️  Password upgrade failed:', upgradeErr.message);
            }
        }
        
        // Generate JWT token for user
        const token = jwt.sign(
            { id: user.id, username: user.username, role: 'user' },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        // Cookie used for server-side guarding of static pages like history.html.
        // Not HttpOnly so existing client-side logout cookie clearing keeps working.
        res.cookie('pragya_user_token', token, {
            sameSite: 'lax',
            maxAge: 24 * 60 * 60 * 1000,
            path: '/'
        });
        
        res.json({
            success: true,
            token: token,
            username: user.username,
            operatorType: user.operator_type,
            operatorNo: user.operator_no,
            message: 'Login successful'
        });
        
    } catch (error) {
        console.error('User login error:', error);
        res.status(500).json({
            success: false,
            message: 'Server error during login'
        });
    }
});

// Verify User Token
app.post('/api/auth/verify-user', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    
    if (!token) {
        return res.status(401).json({ success: false, message: 'Access token required' });
    }
    
    try {
        // Verify JWT token
        const decoded = jwt.verify(token, JWT_SECRET);
        
        // CRITICAL: Check if user still exists in database
        const result = await pool.query(
            'SELECT id, username, operator_type, operator_no FROM users WHERE username = $1',
            [decoded.username]
        );
        
        if (result.rows.length === 0) {
            // User was deleted - token is no longer valid
            return res.status(403).json({ 
                success: false, 
                message: 'User account no longer exists',
                deleted: true 
            });
        }
        
        res.json({
            success: true,
            username: decoded.username,
            role: decoded.role,
            operatorType: result.rows[0].operator_type,
            operatorNo: result.rows[0].operator_no,
            message: 'Token is valid'
        });
    } catch (err) {
        return res.status(403).json({ 
            success: false, 
            message: 'Invalid or expired token' 
        });
    }
});

// ==================== API ROUTES (Protected) ====================

// GET all users (Protected) - WITHOUT passwords
app.get('/api/users', verifyToken, async (req, res) => {
    try {
        // SECURITY: Never return passwords - only safe fields
        const result = await pool.query('SELECT id, username, operator_type, operator_no, created_at FROM users ORDER BY id');
        res.json({
            success: true,
            users: result.rows
        });
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch users'
        });
    }
});

// GET single user by ID (Protected) - WITHOUT password
app.get('/api/users/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        // SECURITY: Never return passwords - only safe fields
        const result = await pool.query('SELECT id, username, operator_type, operator_no, created_at FROM users WHERE id = $1', [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }
        
        res.json({
            success: true,
            user: result.rows[0]
        });
    } catch (error) {
        console.error('Error fetching user:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch user'
        });
    }
});

// POST create new user (Protected)
app.post('/api/users', verifyToken, async (req, res) => {
    try {
        const { username, password, operatorType, operatorNo } = req.body;
        
        // Validation
        if (!username || !password || !operatorType || !operatorNo) {
            return res.status(400).json({
                success: false,
                error: 'Username, password, operator type, and operator number are required'
            });
        }
        
        // Check if username already exists
        const checkResult = await pool.query('SELECT id FROM users WHERE username = $1', [username]);
        if (checkResult.rows.length > 0) {
            return res.status(409).json({
                success: false,
                error: 'Username already exists'
            });
        }
        
        // SECURITY: Hash password before storing
        const hashedPassword = await bcrypt.hash(password, 10);
        
        // Insert new user with hashed password
        const result = await pool.query(
            'INSERT INTO users (username, password, operator_type, operator_no) VALUES ($1, $2, $3, $4) RETURNING id, username, operator_type, operator_no, created_at',
            [username, hashedPassword, operatorType, operatorNo]
        );
        
        console.log(`✅ User created: ${username}`);
        
        // SECURITY: Never return password in response
        res.status(201).json({
            success: true,
            message: 'User created successfully',
            user: result.rows[0]
        });
    } catch (error) {
        console.error('Error creating user:', error);
        // Provide a more specific error where possible
        if (error && error.code === '23502') {
            return res.status(400).json({
                success: false,
                error: 'Username, password, operator type, and operator number are required'
            });
        }
        if (error && error.code === '42703') {
            return res.status(500).json({
                success: false,
                error: 'Database schema is missing required user fields. Please restart the server to run migrations.'
            });
        }
        res.status(500).json({
            success: false,
            error: error?.message || 'Failed to create user'
        });
    }
});

// PUT update user (Protected)
app.put('/api/users/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { username, password, operatorType, operatorNo } = req.body;
        
        // Validation
        if (!username || !password || !operatorType || !operatorNo) {
            return res.status(400).json({
                success: false,
                error: 'Username, password, operator type, and operator number are required'
            });
        }
        
        // Check if user exists
        const checkResult = await pool.query('SELECT id FROM users WHERE id = $1', [id]);
        if (checkResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }
        
        // Check if new username conflicts with another user
        const conflictResult = await pool.query(
            'SELECT id FROM users WHERE username = $1 AND id != $2',
            [username, id]
        );
        if (conflictResult.rows.length > 0) {
            return res.status(409).json({
                success: false,
                error: 'Username already exists'
            });
        }
        
        // SECURITY: Hash password before updating
        const hashedPassword = await bcrypt.hash(password, 10);
        
        // Update user with hashed password
        const result = await pool.query(
            'UPDATE users SET username = $1, password = $2, operator_type = $3, operator_no = $4 WHERE id = $5 RETURNING id, username, operator_type, operator_no, created_at',
            [username, hashedPassword, operatorType, operatorNo, id]
        );
        
        console.log(`✅ User updated: ${username}`);
        
        // SECURITY: Never return password in response
        res.json({
            success: true,
            message: 'User updated successfully',
            user: result.rows[0]
        });
    } catch (error) {
        console.error('Error updating user:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to update user'
        });
    }
});

// DELETE user (Protected)
app.delete('/api/users/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        
        // Check if user exists
        const checkResult = await pool.query('SELECT username FROM users WHERE id = $1', [id]);
        if (checkResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }
        
        const username = checkResult.rows[0].username;
        
        // Delete user
        await pool.query('DELETE FROM users WHERE id = $1', [id]);
        
        console.log(`✅ User deleted: ${username}`);
        
        res.json({
            success: true,
            message: 'User deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting user:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete user'
        });
    }
});

// ========================================
// HEAT EXCHANGER FORM ENTRIES API
// ========================================

// Generate Global Serial Range (MANDATORY BUSINESS LOGIC):
// - Unit letters: H (Heat Exchanger), C (Condensing Unit), E (Evaporator Unit)
// - Sequence (00001, 00002, ...) is GLOBAL across ALL unit types
// - Fetch lastGeneratedEndSerialNumber (NUMERIC) from DB (GLOBAL)
// - New Start Serial = lastGeneratedEndSerialNumber
// - New End Serial = lastGeneratedEndSerialNumber + quantity
// - Persist End as the new lastGeneratedEndSerialNumber via saving serial_end_number
// - Returned format:
//     startSerialNumber, endSerialNumber, serialRange: "<start> to <end>"
async function generateGlobalSerialRange(dateManufacture, unitType, quantity = 1) {
    try {
        const quantityInt = Number.parseInt(quantity, 10);
        const quantityToApply = Number.isFinite(quantityInt) && quantityInt > 0 ? quantityInt : 1;

        // Determine unit letter prefix
        let unitLetter;
        switch(unitType) {
            case 'heat-exchanger':
                unitLetter = 'H';
                break;
            case 'condensing-unit':
                unitLetter = 'C';
                break;
            case 'evaporator-unit':
                unitLetter = 'E';
                break;
            default:
                throw new Error(`Invalid unit type: ${unitType}`);
        }
        
        // Use the selected manufacture date to build prefix
        const selectedDate = new Date(dateManufacture);
        const month = String(selectedDate.getMonth() + 1).padStart(2, '0'); // 01-12
        const year = String(selectedDate.getFullYear()).slice(-2); // Last 2 digits
        
        const prefix = `${unitLetter}${month}${year}`; // e.g., H1225, C1225, E1225
        
        console.log(`\n🔢 GLOBAL SERIAL NUMBER GENERATION`);
        console.log(`📅 Date: ${dateManufacture} → Unit: ${unitType} → Prefix: ${prefix}`);
        console.log(`📦 Quantity: ${quantity} → Applied: ${quantityToApply}`);
        
        // CRITICAL: Search ALL three tables to find the GLOBAL maximum *END* sequence number.
        // For older rows (before ranges), serial_end_number may be NULL.
        // For newer rows, serial_number stores START and serial_end_number stores END.
        // We therefore use COALESCE(serial_end_number, serial_number) as the "used" serial.
        const client = await pool.connect();
        let maxSequenceNumber = 0;
        
        try {
            // Query all three tables and find the maximum sequence number
                        const query = `
                                WITH all_serials AS (
                                        SELECT COALESCE(serial_end_number, serial_number) AS serial_value
                                        FROM heat_exchanger_entries
                                        WHERE COALESCE(serial_end_number, serial_number) IS NOT NULL
                                            AND COALESCE(serial_end_number, serial_number) != ''
                                        UNION ALL
                                        SELECT COALESCE(serial_end_number, serial_number) AS serial_value
                                        FROM condensing_unit_entries
                                        WHERE COALESCE(serial_end_number, serial_number) IS NOT NULL
                                            AND COALESCE(serial_end_number, serial_number) != ''
                                        UNION ALL
                                        SELECT COALESCE(serial_end_number, serial_number) AS serial_value
                                        FROM evaporator_unit_entries
                                        WHERE COALESCE(serial_end_number, serial_number) IS NOT NULL
                                            AND COALESCE(serial_end_number, serial_number) != ''
                                )
                                SELECT serial_value AS serial_number,
                                             CAST(SUBSTRING(serial_value FROM POSITION('-' IN serial_value) + 1) AS INTEGER) AS sequence
                                FROM all_serials
                                WHERE serial_value LIKE '%-%'
                                ORDER BY sequence DESC
                                LIMIT 1
                        `;
            
            const result = await client.query(query);
            
            if (result.rows.length > 0) {
                const latestSerial = result.rows[0];
                maxSequenceNumber = latestSerial.sequence;
                console.log(`📊 Found GLOBAL maximum serial: ${latestSerial.serial_number} (Sequence: ${maxSequenceNumber})`);
                
                // Show last 10 serials GLOBALLY for debugging
                                const debugQuery = `
                                        WITH all_serials AS (
                                                SELECT COALESCE(serial_end_number, serial_number) AS serial_value, 'Heat Exchanger' AS unit_type, created_at
                                                FROM heat_exchanger_entries
                                                WHERE COALESCE(serial_end_number, serial_number) IS NOT NULL
                                                    AND COALESCE(serial_end_number, serial_number) != ''
                                                UNION ALL
                                                SELECT COALESCE(serial_end_number, serial_number) AS serial_value, 'Condensing Unit' AS unit_type, created_at
                                                FROM condensing_unit_entries
                                                WHERE COALESCE(serial_end_number, serial_number) IS NOT NULL
                                                    AND COALESCE(serial_end_number, serial_number) != ''
                                                UNION ALL
                                                SELECT COALESCE(serial_end_number, serial_number) AS serial_value, 'Evaporator Unit' AS unit_type, created_at
                                                FROM evaporator_unit_entries
                                                WHERE COALESCE(serial_end_number, serial_number) IS NOT NULL
                                                    AND COALESCE(serial_end_number, serial_number) != ''
                                        )
                                        SELECT serial_value AS serial_number, unit_type, created_at,
                                                     CAST(SUBSTRING(serial_value FROM POSITION('-' IN serial_value) + 1) AS INTEGER) AS sequence
                                        FROM all_serials
                                        WHERE serial_value LIKE '%-%'
                                        ORDER BY sequence DESC
                                        LIMIT 10
                                `;
                
                const debugResult = await client.query(debugQuery);
                console.log(`📋 Last 10 serials GLOBALLY (all units, sorted by sequence):`);
                debugResult.rows.forEach((row, idx) => {
                    const prefixPart = row.serial_number.split('-')[0];
                    console.log(`   ${idx + 1}. ${row.serial_number} [Unit: ${row.unit_type}, Prefix: ${prefixPart}, Seq: ${row.sequence}]`);
                });
            } else {
                console.log(`📝 No existing serials found - Starting global sequence from 0`);
            }
        } finally {
            client.release();
        }

        // Allocate range using the REQUIRED rule:
        // start = lastGeneratedEndSerialNumber (maxSequenceNumber)
        // end   = lastGeneratedEndSerialNumber + quantity
        const startSequenceNumber = maxSequenceNumber;
        const endSequenceNumber = maxSequenceNumber + quantityToApply;

        console.log(`➕ GLOBAL ALLOCATION (RULE): lastEnd=${maxSequenceNumber} → start=${startSequenceNumber}, end=${endSequenceNumber} (qty=${quantityToApply})`);

        const startSerialNumber = `${prefix}-${String(startSequenceNumber).padStart(5, '0')}`;
        const endSerialNumber = `${prefix}-${String(endSequenceNumber).padStart(5, '0')}`;
        const serialRange = `${startSerialNumber} to ${endSerialNumber}`;

        console.log(`✅ GENERATED GLOBAL SERIAL RANGE: ${serialRange}`);
        console.log(`   ├─ Unit Type: ${unitType}`);
        console.log(`   ├─ Unit Letter: ${unitLetter}`);
        console.log(`   ├─ Date: ${dateManufacture}`);
        console.log(`   ├─ Prefix (Unit+Date): ${prefix}`);
        console.log(`   ├─ Previous GLOBAL Max: ${maxSequenceNumber}`);
        console.log(`   ├─ Start Sequence: ${startSequenceNumber}`);
        console.log(`   ├─ End Sequence: ${endSequenceNumber}`);
        console.log(`   ├─ Quantity Applied: ${quantityToApply}`);
        console.log(`   ├─ Start Serial: ${startSerialNumber}`);
        console.log(`   ├─ End Serial: ${endSerialNumber}`);
        console.log(`   └─ Range: ${serialRange}`);
        console.log(`🌍 Sequence is GLOBAL - shared across ALL equipment types`);
        console.log(`🎯 Next start for ANY unit will be: ...${String(endSequenceNumber).padStart(5, '0')}\n`);

        return {
            prefix,
            quantity: quantityToApply,
            startSequenceNumber,
            endSequenceNumber,
            startSerialNumber,
            endSerialNumber,
            serialRange
        };
        
    } catch (error) {
        console.error('❌ Error generating global serial number:', error);
        throw error;
    }
}

// Legacy helper for Heat Exchanger (kept for readability)
async function generateSerialNumber(dateManufacture, quantity = 1) {
    return generateGlobalSerialRange(dateManufacture, 'heat-exchanger', quantity);
}

// ==================== FP APPROVAL FLOW API ====================

// Save FP Approval Data (RM Code Approval Flow)
app.post('/api/heat-exchanger/save-fp-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 FP APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);
        
        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            fpOperatorCodes,
            approvedAt,
            operatorNo,
            unitType,
            status
        } = req.body;

        // Validate required fields
        if (!username || !modelNumber || !quantity || !dateManufacture || !orderId || !rmAluminiumDetails || !fpOperatorCodes) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        console.log(`\n📋 FP APPROVAL DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber}`);
        console.log(`   📅 Date: ${dateManufacture}`);
        console.log(`   📊 Quantity: ${quantity}`);
        console.log(`   🆔 Order ID: ${orderId}`);
        console.log(`   🔢 FP Codes Count: ${fpOperatorCodes.length}`);
        console.log(`   🔑 Operator No: ${operatorNo || 'N/A'}`);
        console.log(`   📋 Unit Type: ${unitType || 'heat-exchanger'}`);
        console.log(`   ✅ Status: ${status || 'approved'}`);

        // Create table if it doesn't exist (with extended columns for HPB workflow)
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS fp_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                rm_aluminium_details VARCHAR(255) NOT NULL,
                fp_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                operator_no VARCHAR(100),
                unit_type VARCHAR(50) DEFAULT 'heat-exchanger',
                status VARCHAR(50) DEFAULT 'approved'
            );
        `;
        
        await safeQuery(createTableQuery);

        // Ensure extended columns exist for HPB workflow (migration for existing tables)
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS unit_type VARCHAR(50) DEFAULT \'heat-exchanger\'');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'approved\'');

        // Insert FP approval data
        const insertQuery = `
            INSERT INTO fp_approval_records (
                username, model_number, quantity, date_manufacture,
                order_id, rm_aluminium_details, fp_codes, approved_at,
                operator_no, unit_type, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            modelNumber,
            parseInt(quantity),
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            JSON.stringify(fpOperatorCodes),
            approvedAt || new Date().toISOString(),
            operatorNo || null,
            unitType || 'heat-exchanger',
            status || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ FP APPROVAL SAVED: ID ${result.rows[0].id}`);
        console.log(`📊 Stored ${fpOperatorCodes.length} FP operator codes`);

        res.status(201).json({
            success: true,
            message: 'FP approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving FP approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save FP approval data',
            details: error.message
        });
    }
});

// Handle FP Rejection for Heat Exchanger
app.post('/api/heat-exchanger/fp-reject', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`❌ HEAT EXCHANGER FP REJECTION REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);

        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            operatorNo,
            unitType
        } = req.body;

        if (!username) {
            return res.status(400).json({
                success: false,
                error: 'Username is required'
            });
        }

        console.log(`\n📋 HEAT EXCHANGER FP REJECTION DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber || 'N/A'}`);
        console.log(`   📅 Date: ${dateManufacture || 'N/A'}`);
        console.log(`   📊 Quantity: ${quantity || 0}`);
        console.log(`   🆔 Order ID: ${orderId || 'N/A'}`);
        console.log(`   🔑 Operator No: ${operatorNo || 'N/A'}`);
        console.log(`   📋 Unit Type: ${unitType || 'heat-exchanger'}`);
        console.log(`   ❌ Status: REJECTED`);

        // Ensure fp_approval_records table exists
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS fp_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                rm_aluminium_details VARCHAR(255) NOT NULL,
                fp_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                operator_no VARCHAR(100),
                unit_type VARCHAR(50) DEFAULT 'heat-exchanger',
                status VARCHAR(50) DEFAULT 'approved'
            );
        `;

        await safeQuery(createTableQuery);

        // Ensure extended columns exist
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS unit_type VARCHAR(50) DEFAULT \'heat-exchanger\'');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'approved\'');

        const insertQuery = `
            INSERT INTO fp_approval_records (
                username, model_number, quantity, date_manufacture,
                order_id, rm_aluminium_details, fp_codes, approved_at,
                operator_no, unit_type, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            modelNumber || '',
            parseInt(quantity) || 0,
            dateManufacture || new Date().toISOString().split('T')[0],
            orderId || '',
            rmAluminiumDetails || 'REJECTED',
            JSON.stringify([]),
            new Date().toISOString(),
            operatorNo || null,
            unitType || 'heat-exchanger',
            'rejected'
        ];

        const result = await pool.query(insertQuery, values);

        console.log(`❌ HEAT EXCHANGER FP REJECTION SAVED: ID ${result.rows[0].id}`);
        console.log(`📊 Status confirmed as: ${result.rows[0].status}`);

        res.status(201).json({
            success: true,
            message: 'Heat Exchanger FP rejection saved successfully',
            data: result.rows[0]
        });
    } catch (error) {
        console.error('Error saving Heat Exchanger FP rejection:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Heat Exchanger FP rejection',
            details: error.message
        });
    }
});

// Get FP Approval Records for a user
app.get('/api/heat-exchanger/fp-approvals/:username', async (req, res) => {
    try {
        const { username } = req.params;
        
        const query = `
            SELECT * FROM fp_approval_records 
            WHERE username = $1 
            ORDER BY created_at DESC
        `;
        
        const result = await pool.query(query, [username]);
        
        res.json({
            success: true,
            count: result.rows.length,
            data: result.rows
        });
    } catch (error) {
        console.error('Error fetching FP approvals:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch FP approval records'
        });
    }
});

// ==================== HPB WORKFLOW API ====================

// ========================================
// HELPER: Filter only APPROVED codes from a codes array
// This enforces the APPROVAL-ONLY FORWARD FLOW
// ========================================
function normalizeOperatorCodeItem(code) {
    if (code == null) return null;
    // Legacy format: array of strings
    if (typeof code === 'string') {
        return { code: String(code), status: 'approved' };
    }
    if (typeof code === 'object') {
        const codeValue = code.code != null ? String(code.code) : '';
        const statusValue = String(code.status || 'approved').toLowerCase().trim() || 'approved';
        return { ...code, code: codeValue, status: statusValue };
    }
    return null;
}

function normalizeOperatorCodesArray(codes) {
    if (!Array.isArray(codes)) return [];
    return codes.map(normalizeOperatorCodeItem).filter(Boolean);
}

function filterApprovedCodes(codes) {
    return normalizeOperatorCodesArray(codes).filter(code => code.status === 'approved');
}

// Helper: Count approved codes
function countApprovedCodes(codes) {
    return filterApprovedCodes(codes).length;
}

// Helper: Count rejected codes
function countRejectedCodes(codes) {
    return normalizeOperatorCodesArray(codes).filter(code => code.status === 'rejected').length;
}

// Inspector gate: block serial generation if Packer has rejected codes
async function enforceInspectorNotBlockedByPacker(orderId, unitType) {
    try {
        const query = `
            SELECT * FROM packer_approval_records
            WHERE order_id = $1 AND unit_type = $2
            ORDER BY created_at DESC
            LIMIT 1
        `;
        const result = await pool.query(query, [orderId, unitType || 'heat-exchanger']);
        const record = result.rows[0];

        if (!record) {
            return { allowed: false, error: 'Previous stage approval not found. Approval not allowed.' };
        }

        const allCodes = record.packer_codes || [];
        const rejectedCount = countRejectedCodes(allCodes);
        const status = String(record.status || '').toLowerCase().trim();
        const blocked = status === 'rejected' || rejectedCount > 0;

        if (blocked) {
            return { allowed: false, error: 'Previous stage has rejected codes. Approval not allowed.', rejectedCount };
        }
        return { allowed: true, rejectedCount: 0 };
    } catch (error) {
        if (error && error.code === '42P01') {
            return { allowed: false, error: 'Previous stage approval not found. Approval not allowed.' };
        }
        throw error;
    }
}

// Lookup FP Approval by Operator Number (for HPB Operator workflow)
app.get('/api/workflow/fp-approval/by-operator-no/:operatorNo', async (req, res) => {
    try {
        const { operatorNo } = req.params;
        const { unitType, orderId } = req.query;

        console.log(`\n${'='.repeat(60)}`);
        console.log(`🔍 FP APPROVAL LOOKUP BY OPERATOR NO`);
        console.log(`${'='.repeat(60)}`);
        console.log(`   🔑 Operator No: ${operatorNo}`);
        console.log(`   📋 Unit Type: ${unitType || 'any'}`);
        console.log(`   🆔 Order ID: ${orderId || 'any'}`);

        // Ensure extended columns exist
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS unit_type VARCHAR(50) DEFAULT \'heat-exchanger\'');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'approved\'');

        // Build query based on provided filters
        let query = `
            SELECT * FROM fp_approval_records 
            WHERE 1=1
        `;
        const params = [];
        let paramIndex = 1;

        // Apply Operator No filter unless it's a special lookup (HPB-LOOKUP)
        if (operatorNo && operatorNo !== 'HPB-LOOKUP') {
            query += ` AND operator_no = $${paramIndex}`;
            params.push(operatorNo);
            paramIndex++;
        }

        if (unitType) {
            query += ` AND unit_type = $${paramIndex}`;
            params.push(unitType);
            paramIndex++;
        }

        if (orderId) {
            query += ` AND order_id = $${paramIndex}`;
            params.push(orderId);
            paramIndex++;
        }

        query += ` ORDER BY created_at DESC LIMIT 1`;

        const result = await pool.query(query, params);

        if (result.rows.length === 0) {
            console.log(`   ❌ No matching FP approval found`);
            return res.json({
                success: true,
                found: false,
                message: 'No FP approval record found for this operator'
            });
        }

        const record = result.rows[0];
        console.log(`   ✅ Found FP approval: ID ${record.id}, Status: ${record.status}`);

        // APPROVAL-ONLY FORWARD FLOW: Filter to only approved codes
        const allCodes = record.fp_codes || [];
        const approvedCodes = filterApprovedCodes(allCodes);
        const approvedCount = approvedCodes.length;
        
        console.log(`   📊 Total codes: ${allCodes.length}, Approved: ${approvedCount}`);

        // SPECIAL RULE: When HPB looks up FP codes (HPB-LOOKUP), return ALL codes
        // so HPB can see rejected positions and generate HPB codes by sequence index.
        const isHpbLookup = operatorNo === 'HPB-LOOKUP';
        const codesToReturn = isHpbLookup ? normalizeOperatorCodesArray(allCodes) : approvedCodes;
        console.log(`   🔑 Lookup mode: ${isHpbLookup ? 'HPB (all codes)' : 'Standard (approved only)'}`);

        res.json({
            success: true,
            found: true,
            data: {
                id: record.id,
                username: record.username,
                modelNumber: record.model_number,
                quantity: record.quantity,
                dateManufacture: record.date_manufacture,
                orderId: record.order_id,
                rmAluminiumDetails: record.rm_aluminium_details,
                fpOperatorCodes: codesToReturn, // HPB gets all codes, others get approved-only
                allFpOperatorCodes: allCodes, // Full list for the owner to see
                approvedCount: approvedCount, // Count of approved codes for next operator
                approvedAt: record.approved_at,
                operatorNo: record.operator_no,
                unitType: record.unit_type,
                status: record.status
            }
        });

    } catch (error) {
        console.error('Error looking up FP approval by operator no:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup FP approval',
            details: error.message
        });
    }
});

// Save HPB Approval (for HPB Operator workflow)
app.post('/api/workflow/hpb-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 HPB APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);

        const {
            username,
            fpApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber,
            quantity,
            dateManufacture,
            rmCopperDetails,
            hpbOperatorCodes,
            approvedAt,
            status
        } = req.body;

        const normalizedStatus = String(status || 'approved').toLowerCase().trim();
        const isRejection = normalizedStatus === 'rejected';

        // Validate required fields
        // For rejection, allow missing rmCopperDetails/hpbOperatorCodes (we'll default them).
        if (!username || !fpApprovalId || !operatorNo || !unitType || !orderId || (!isRejection && (!rmCopperDetails || !hpbOperatorCodes))) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        console.log(`\n📋 HPB APPROVAL DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   🔗 FP Approval ID: ${fpApprovalId}`);
        console.log(`   🔑 Operator No: ${operatorNo}`);
        console.log(`   📋 Unit Type: ${unitType}`);
        console.log(`   🆔 Order ID: ${orderId}`);
        console.log(`   📦 Model: ${modelNumber || 'N/A'}`);
        console.log(`   📊 Quantity: ${quantity || 'N/A'}`);
        console.log(`   🔧 RM Copper Details: ${rmCopperDetails || 'N/A'}`);
        console.log(`   ✅ Status: ${normalizedStatus}`);
        console.log(`   🔢 HPB Codes Count: ${Array.isArray(hpbOperatorCodes) ? hpbOperatorCodes.length : 0}`);

        // Create HPB approval records table if it doesn't exist
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS hpb_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                fp_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                rm_copper_details VARCHAR(255) NOT NULL,
                hpb_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;

        await safeQuery(createTableQuery);

        // Insert HPB approval data
        const insertQuery = `
            INSERT INTO hpb_approval_records (
                username, fp_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture, rm_copper_details,
                hpb_codes, approved_at, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            RETURNING *
        `;

        const values = [
            username,
            fpApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber || null,
            quantity ? parseInt(quantity) : null,
            dateManufacture || null,
            rmCopperDetails || (isRejection ? 'REJECTED' : ''),
            JSON.stringify(Array.isArray(hpbOperatorCodes) ? hpbOperatorCodes : []),
            approvedAt || new Date().toISOString(),
            normalizedStatus || 'approved'
        ];

        const result = await pool.query(insertQuery, values);

        console.log(`✅ HPB APPROVAL SAVED: ID ${result.rows[0].id}`);
        console.log(`📊 Stored ${Array.isArray(hpbOperatorCodes) ? hpbOperatorCodes.length : 0} HPB operator codes`);

        res.status(201).json({
            success: true,
            message: 'HPB approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving HPB approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save HPB approval data',
            details: error.message
        });
    }
});

// Lookup HPB Approval (for Lacing Operator workflow)
app.get('/api/workflow/hpb-approval/by-operator-no/:operatorNo', async (req, res) => {
    try {
        const { operatorNo } = req.params;
        const { unitType, orderId } = req.query;
        
        console.log(`🔍 Looking up HPB approval for Operator: ${operatorNo}, Order: ${orderId}, UnitType: ${unitType}`);
        
        // For Lacing/Expansion lookups, just query by order_id and unit_type (not operator_no)
        // HPB approvals are created by HPB operators, so we should not filter by the current operator
        let query = `
            SELECT * FROM hpb_approval_records 
            WHERE order_id = $1 AND unit_type = $2
            ORDER BY created_at DESC 
            LIMIT 1
        `;
        const params = [orderId, unitType];
        
        console.log(`   📝 Query: ${query}`);
        console.log(`   📝 Params: ${JSON.stringify(params)}`);

        const result = await pool.query(query, params);

        if (result.rows.length === 0) {
            console.log(`   ❌ No matching HPB approval found`);
            return res.json({
                success: true,
                found: false,
                message: 'No HPB approval record found'
            });
        }

        const record = result.rows[0];
        console.log(`   ✅ Found HPB approval: ID ${record.id}, Status: ${record.status}`);

        // APPROVAL-ONLY FORWARD FLOW: Filter to only approved codes
        const allCodes = record.hpb_codes || [];
        const approvedCodes = filterApprovedCodes(allCodes);
        const approvedCount = approvedCodes.length;
        
        console.log(`   📊 Total HPB codes: ${allCodes.length}, Approved: ${approvedCount}`);

        // SPECIAL RULE: HPB (and Inspector) can request ALL HPB codes.
        // Downstream operators must only see approved codes.
        const isFullCodesLookup = operatorNo === 'INSPECTOR' || operatorNo === 'HPB-LOOKUP';
        const codesToReturn = isFullCodesLookup ? allCodes : approvedCodes;
        console.log(`   🔑 Lookup mode: ${isFullCodesLookup ? 'Full (all codes)' : 'Downstream (approved only)'}`);

        res.json({
            success: true,
            found: true,
            data: {
                id: record.id,
                username: record.username,
                fpApprovalId: record.fp_approval_id,
                modelNumber: record.model_number,
                quantity: record.quantity,
                dateManufacture: record.date_manufacture,
                orderId: record.order_id,
                rmCopperDetails: record.rm_copper_details,
                hpbOperatorCodes: codesToReturn, // HPB gets all, downstream gets approved only
                allHpbOperatorCodes: allCodes, // Full list for backward compatibility
                approvedCount: approvedCount, // Count of approved codes for next operator
                approvedAt: record.approved_at,
                operatorNo: record.operator_no,
                unitType: record.unit_type,
                status: record.status
            }
        });

    } catch (error) {
        console.error('Error looking up HPB approval:', error);
        
        // Handle case where table doesn't exist yet (42P01 = undefined_table)
        if (error.code === '42P01') {
            console.log('   ⚠️ HPB approval table does not exist yet - returning not found');
            return res.json({
                success: true,
                found: false,
                message: 'No HPB approval records exist yet'
            });
        }
        
        res.status(500).json({
            success: false,
            error: 'Failed to lookup HPB approval',
            details: error.message
        });
    }
});

// ========================================
// PRODUCT COUNT CALCULATION API
// ========================================
// Product Count = Total positions MINUS positions rejected in ANY previous stage
// This ensures rejected positions from FP, HPB, etc. are ALL excluded
// 
// IMPORTANT: Position is determined by the RUNNING NUMBER in the code
// (e.g., "1" from "FP1-01-2026-1"), NOT the array index.
// This ensures that if FP rejects position 1, it stays rejected even if
// HPB later generates and approves a code for position 1.

app.get('/api/workflow/compute-product-count', async (req, res) => {
    try {
        const { orderId, unitType, upToStage } = req.query;

        console.log(`\n${'='.repeat(60)}`);
        console.log(`📊 COMPUTE PRODUCT COUNT`);
        console.log(`${'='.repeat(60)}`);
        console.log(`   🆔 Order ID: ${orderId}`);
        console.log(`   📋 Unit Type: ${unitType}`);
        console.log(`   📍 Up To Stage: ${upToStage || 'all'}`);

        if (!orderId || !unitType) {
            return res.status(400).json({
                success: false,
                error: 'orderId and unitType are required'
            });
        }

        // Define stage order for determining which stages to check
        const stageOrder = ['fp', 'hpb', 'lacing', 'expansion', 'brazer', 'leak_testing', 'packer'];
        const stageTableMap = {
            'fp': { table: 'fp_approval_records', column: 'fp_codes' },
            'hpb': { table: 'hpb_approval_records', column: 'hpb_codes' },
            'lacing': { table: 'lacing_approval_records', column: 'lacing_codes' },
            'expansion': { table: 'expansion_approval_records', column: 'expansion_codes' },
            'brazer': { table: 'brazer_approval_records', column: 'brazer_codes' },
            'leak_testing': { table: 'leak_testing_approval_records', column: 'leak_testing_codes' },
            'packer': { table: 'packer_approval_records', column: 'packer_codes' }
        };

        // Determine which stages to check based on upToStage parameter
        let stagesToCheck = stageOrder;
        if (upToStage) {
            const normalizedUpTo = String(upToStage).toLowerCase().trim();
            const stageIndex = stageOrder.indexOf(normalizedUpTo);
            if (stageIndex !== -1) {
                // Include all stages UP TO (but not including) the specified stage
                stagesToCheck = stageOrder.slice(0, stageIndex);
            }
        }

        console.log(`   🔍 Checking stages: ${stagesToCheck.join(', ')}`);

        // Helper function to extract running number from operator code
        // Code format: PREFIX-MM-YYYY-RUNNING (e.g., FP1-01-2026-1)
        function extractRunningNumber(codeStr) {
            const raw = String(codeStr || '').trim();
            const parts = raw.split('-').map(p => p.trim()).filter(Boolean);
            if (parts.length < 4) return null;
            const runningNumber = parseInt(parts[parts.length - 1], 10);
            return Number.isInteger(runningNumber) ? runningNumber : null;
        }

        // Collect all rejected positions (by running number) across all relevant stages
        const rejectedPositions = new Set();
        let totalPositions = 0;
        let fpRecordFound = false;

        for (const stage of stagesToCheck) {
            const mapping = stageTableMap[stage];
            if (!mapping) continue;

            try {
                const query = `
                    SELECT ${mapping.column}, quantity 
                    FROM ${mapping.table} 
                    WHERE order_id = $1 AND unit_type = $2 
                    ORDER BY created_at DESC 
                    LIMIT 1
                `;
                const result = await pool.query(query, [orderId, unitType]);

                if (result.rows.length > 0) {
                    const row = result.rows[0];
                    
                    // Get total positions from FP stage (the original quantity)
                    if (stage === 'fp' && row.quantity) {
                        totalPositions = parseInt(row.quantity) || 0;
                        fpRecordFound = true;
                        console.log(`   📦 Total positions from FP: ${totalPositions}`);
                    }

                    // Parse codes and find rejected positions
                    let codes = row[mapping.column];
                    if (typeof codes === 'string') {
                        codes = JSON.parse(codes);
                    }

                    if (Array.isArray(codes)) {
                        codes.forEach((code, index) => {
                            const codeObj = typeof code === 'object' ? code : { code };
                            const status = String(codeObj.status || 'approved').toLowerCase().trim();
                            
                            if (status === 'rejected') {
                                // Extract position from the RUNNING NUMBER in the code
                                // This is critical: position 1 rejected at FP stays rejected
                                // even if HPB generates and approves position 1
                                const runningNumber = extractRunningNumber(codeObj.code);
                                const position = runningNumber !== null ? runningNumber : (index + 1);
                                
                                rejectedPositions.add(position);
                                console.log(`   ❌ ${stage.toUpperCase()} rejected position ${position}: ${codeObj.code || 'N/A'}`);
                            }
                        });
                    }
                }
            } catch (stageErr) {
                // Table might not exist yet, skip it
                if (stageErr.code !== '42P01') {
                    console.warn(`   ⚠️ Error checking ${stage} stage:`, stageErr.message);
                }
            }
        }

        // If no FP record found, try to get quantity from request or default to 0
        if (!fpRecordFound) {
            console.log(`   ⚠️ No FP record found for order ${orderId}`);
        }

        const rejectedCount = rejectedPositions.size;
        const productCount = Math.max(0, totalPositions - rejectedCount);

        console.log(`   📊 Summary:`);
        console.log(`      Total positions: ${totalPositions}`);
        console.log(`      Rejected positions: ${rejectedCount} [${[...rejectedPositions].sort((a,b) => a-b).join(', ')}]`);
        console.log(`      Product Count: ${productCount}`);

        res.json({
            success: true,
            data: {
                orderId,
                unitType,
                totalPositions,
                rejectedPositions: [...rejectedPositions].sort((a, b) => a - b),
                rejectedCount,
                productCount,
                stagesChecked: stagesToCheck
            }
        });

    } catch (error) {
        console.error('Error computing product count:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to compute product count',
            details: error.message
        });
    }
});

// Save Lacing Approval (for Lacing Operator workflow)
app.post('/api/workflow/lacing-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 LACING APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);

        const {
            username,
            hpbApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber,
            quantity,
            dateManufacture,
            productCount,
            lacingOperatorCodes,
            approvedAt,
            status
        } = req.body;

        const normalizedStatus = String(status || 'approved').toLowerCase().trim();
        const isRejection = normalizedStatus === 'rejected';

        // For rejection, allow missing codes/productCount; we'll default them.
        if (!username || !hpbApprovalId || !operatorNo || !orderId || (!isRejection && !lacingOperatorCodes)) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        // Create Lacing approval records table
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS lacing_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                hpb_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                product_count INTEGER,
                lacing_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;

        await safeQuery(createTableQuery);

        // Insert Lacing approval data
        const insertQuery = `
            INSERT INTO lacing_approval_records (
                username, hpb_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture, product_count,
                lacing_codes, approved_at, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            RETURNING *
        `;

        const values = [
            username,
            hpbApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber || null,
            quantity ? parseInt(quantity) : null,
            dateManufacture || null,
            productCount ? parseInt(productCount) : null,
            JSON.stringify(Array.isArray(lacingOperatorCodes) ? lacingOperatorCodes : []),
            approvedAt || new Date().toISOString(),
            normalizedStatus || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ LACING APPROVAL SAVED: ID ${result.rows[0].id}`);

        res.status(201).json({
            success: true,
            message: 'Lacing approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving Lacing approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Lacing approval data',
            details: error.message
        });
    }
});

// Lookup Lacing Approval by Order ID (for Expansion Operator)
app.get('/api/workflow/lacing-approval/by-order', async (req, res) => {
    try {
        const { unitType, orderId } = req.query;
        
        console.log(`\n🔍 LACING APPROVAL LOOKUP BY ORDER`);
        console.log(`   📋 Unit Type: ${unitType}`);
        console.log(`   🆔 Order ID: ${orderId}`);

        if (!orderId) {
            return res.status(400).json({
                success: false,
                error: 'Order ID is required'
            });
        }

        const query = `
            SELECT * FROM lacing_approval_records
            WHERE order_id = $1 AND unit_type = $2
            ORDER BY created_at DESC
            LIMIT 1
        `;

        const result = await pool.query(query, [orderId, unitType]);

        if (result.rows.length === 0) {
            console.log(`   ❌ No matching Lacing approval found`);
            return res.json({
                success: true,
                found: false,
                message: 'No Lacing approval record found'
            });
        }

        const record = result.rows[0];
        console.log(`   ✅ Found Lacing approval: ID ${record.id}, Status: ${record.status}`);

        // APPROVAL-ONLY FORWARD FLOW: Filter to only approved codes
        const allCodes = record.lacing_codes || [];
        const approvedCodes = filterApprovedCodes(allCodes);
        const approvedCount = approvedCodes.length;
        
        console.log(`   📊 Total Lacing codes: ${allCodes.length}, Approved: ${approvedCount}`);

        res.json({
            success: true,
            found: true,
            data: {
                id: record.id,
                username: record.username,
                modelNumber: record.model_number,
                quantity: record.quantity,
                dateManufacture: record.date_manufacture,
                orderId: record.order_id,
                productCount: record.product_count,
                lacingOperatorCodes: approvedCodes, // Only approved codes
                allLacingOperatorCodes: allCodes, // Full list for the owner to see
                approvedCount: approvedCount, // Count of approved codes for next operator
                approvedAt: record.approved_at,
                operatorNo: record.operator_no,
                unitType: record.unit_type,
                status: record.status
            }
        });

    } catch (error) {
        console.error('Error looking up Lacing approval:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup Lacing approval',
            details: error.message
        });
    }
});

// Save Expansion Approval (for Expansion Operator workflow)
app.post('/api/workflow/expansion-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 EXPANSION APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);

        const {
            username,
            lacingApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber,
            quantity,
            dateManufacture,
            expansionOperatorCodes,
            approvedAt,
            status
        } = req.body;

        if (!username || !lacingApprovalId || !operatorNo || !orderId || !expansionOperatorCodes) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        // Create Expansion approval records table
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS expansion_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                lacing_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                expansion_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;

        await safeQuery(createTableQuery);

        // Insert Expansion approval data
        const insertQuery = `
            INSERT INTO expansion_approval_records (
                username, lacing_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture,
                expansion_codes, approved_at, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            lacingApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber || null,
            quantity ? parseInt(quantity) : null,
            dateManufacture || null,
            JSON.stringify(expansionOperatorCodes),
            approvedAt || new Date().toISOString(),
            status || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ EXPANSION APPROVAL SAVED: ID ${result.rows[0].id}`);

        res.status(201).json({
            success: true,
            message: 'Expansion approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving Expansion approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Expansion approval data',
            details: error.message
        });
    }
});

// Lookup Expansion Approval by Order ID (for Brazer Operator workflow)
app.get('/api/workflow/expansion-approval/by-order', async (req, res) => {
    try {
        const { orderId, unitType } = req.query;
        
        console.log(`\n${'='.repeat(60)}`);
        console.log(`🔍 EXPANSION APPROVAL LOOKUP BY ORDER`);
        console.log(`   OrderId: ${orderId}`);
        console.log(`   UnitType: ${unitType}`);
        console.log(`${'='.repeat(60)}`);

        if (!orderId || !unitType) {
            return res.status(400).json({
                success: false,
                error: 'orderId and unitType are required'
            });
        }

        const query = `
            SELECT 
                id, username, lacing_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture,
                expansion_codes, approved_at, status
            FROM expansion_approval_records
            WHERE order_id = $1 AND unit_type = $2
            ORDER BY created_at DESC
            LIMIT 1
        `;

        const result = await pool.query(query, [orderId, unitType]);

        if (result.rows.length === 0) {
            console.log(`   ❌ No matching Expansion approval found`);
            return res.json({
                success: true,
                found: false,
                message: 'No Expansion approval record found'
            });
        }

        const record = result.rows[0];
        console.log(`   ✅ Found Expansion approval: ID ${record.id}, Status: ${record.status}`);

        // APPROVAL-ONLY FORWARD FLOW: Filter to only approved codes
        const allCodes = record.expansion_codes || [];
        const approvedCodes = filterApprovedCodes(allCodes);
        const approvedCount = approvedCodes.length;
        
        console.log(`   📊 Total Expansion codes: ${allCodes.length}, Approved: ${approvedCount}`);

        res.json({
            success: true,
            found: true,
            data: {
                id: record.id,
                username: record.username,
                modelNumber: record.model_number,
                quantity: record.quantity,
                dateManufacture: record.date_manufacture,
                orderId: record.order_id,
                expansionOperatorCodes: approvedCodes, // Only approved codes
                allExpansionOperatorCodes: allCodes, // Full list for the owner to see
                approvedCount: approvedCount, // Count of approved codes for next operator
                approvedAt: record.approved_at,
                operatorNo: record.operator_no,
                unitType: record.unit_type,
                status: record.status
            }
        });

    } catch (error) {
        console.error('Error looking up Expansion approval:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup Expansion approval',
            details: error.message
        });
    }
});

// Save Brazer Approval (for Brazer Operator workflow)
app.post('/api/workflow/brazer-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 BRAZER APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);

        const {
            username,
            expansionApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber,
            quantity,
            dateManufacture,
            brazerOperatorCodes,
            approvedAt,
            status
        } = req.body;

        const normalizedStatus = String(status || 'approved').toLowerCase().trim();
        const isRejection = normalizedStatus === 'rejected';

        // For rejection, allow missing codes; we'll default them.
        if (!username || !expansionApprovalId || !operatorNo || !orderId || (!isRejection && !brazerOperatorCodes)) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        // Create Brazer approval records table
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS brazer_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                expansion_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                brazer_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;

        await safeQuery(createTableQuery);

        // Insert Brazer approval data
        const insertQuery = `
            INSERT INTO brazer_approval_records (
                username, expansion_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture,
                brazer_codes, approved_at, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            expansionApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber || null,
            quantity ? parseInt(quantity) : null,
            dateManufacture || null,
            JSON.stringify(Array.isArray(brazerOperatorCodes) ? brazerOperatorCodes : []),
            approvedAt || new Date().toISOString(),
            normalizedStatus || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ BRAZER APPROVAL SAVED: ID ${result.rows[0].id}`);

        res.status(201).json({
            success: true,
            message: 'Brazer approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving Brazer approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Brazer approval data',
            details: error.message
        });
    }
});

// Lookup Brazer Approval by Order ID (for Leak Testing Operator workflow)
app.get('/api/workflow/brazer-approval/by-order', async (req, res) => {
    try {
        const { orderId, unitType } = req.query;
        
        console.log(`\n${'='.repeat(60)}`);
        console.log(`🔍 BRAZER APPROVAL LOOKUP BY ORDER`);
        console.log(`   OrderId: ${orderId}`);
        console.log(`   UnitType: ${unitType}`);
        console.log(`${'='.repeat(60)}`);

        if (!orderId || !unitType) {
            return res.status(400).json({
                success: false,
                error: 'orderId and unitType are required'
            });
        }

        const query = `
            SELECT 
                id, username, expansion_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture,
                brazer_codes, approved_at, status
            FROM brazer_approval_records
            WHERE order_id = $1 AND unit_type = $2
            ORDER BY created_at DESC
            LIMIT 1
        `;

        const result = await pool.query(query, [orderId, unitType]);

        if (result.rows.length === 0) {
            console.log(`   ❌ No matching Brazer approval found`);
            return res.json({
                success: true,
                found: false,
                message: 'No Brazer approval record found'
            });
        }

        const record = result.rows[0];
        console.log(`   ✅ Found Brazer approval: ID ${record.id}, Status: ${record.status}`);

        // APPROVAL-ONLY FORWARD FLOW: Filter to only approved codes
        const allCodes = record.brazer_codes || [];
        const approvedCodes = filterApprovedCodes(allCodes);
        const approvedCount = approvedCodes.length;
        
        console.log(`   📊 Total Brazer codes: ${allCodes.length}, Approved: ${approvedCount}`);

        res.json({
            success: true,
            found: true,
            data: {
                id: record.id,
                username: record.username,
                modelNumber: record.model_number,
                quantity: record.quantity,
                dateManufacture: record.date_manufacture,
                orderId: record.order_id,
                brazerOperatorCodes: approvedCodes, // Only approved codes
                allBrazerOperatorCodes: allCodes, // Full list for the owner to see
                approvedCount: approvedCount, // Count of approved codes for next operator
                approvedAt: record.approved_at,
                operatorNo: record.operator_no,
                unitType: record.unit_type,
                status: record.status
            }
        });

    } catch (error) {
        console.error('Error looking up Brazer approval:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup Brazer approval',
            details: error.message
        });
    }
});

// Save Leak Testing Approval (for Leak Testing Operator workflow)
app.post('/api/workflow/leak-testing-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 LEAK TESTING APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);

        const {
            username,
            brazerApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber,
            quantity,
            dateManufacture,
            leakTestingOperatorCodes,
            approvedAt,
            status
        } = req.body;

        if (!username || !brazerApprovalId || !operatorNo || !orderId || !leakTestingOperatorCodes) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        // Create Leak Testing approval records table
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS leak_testing_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                brazer_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                leak_testing_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;

        await safeQuery(createTableQuery);

        // Insert Leak Testing approval data
        const insertQuery = `
            INSERT INTO leak_testing_approval_records (
                username, brazer_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture,
                leak_testing_codes, approved_at, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            brazerApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber || null,
            quantity ? parseInt(quantity) : null,
            dateManufacture || null,
            JSON.stringify(leakTestingOperatorCodes),
            approvedAt || new Date().toISOString(),
            status || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ LEAK TESTING APPROVAL SAVED: ID ${result.rows[0].id}`);

        res.status(201).json({
            success: true,
            message: 'Leak Testing approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving Leak Testing approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Leak Testing approval data',
            details: error.message
        });
    }
});

// Lookup Leak Testing Approval by Order ID (for Packer workflow)
app.get('/api/workflow/leak-testing-approval/by-order', async (req, res) => {
    try {
        const { orderId, unitType } = req.query;
        
        console.log(`\n${'='.repeat(60)}`);
        console.log(`🔍 LEAK TESTING APPROVAL LOOKUP BY ORDER`);
        console.log(`   OrderId: ${orderId}`);
        console.log(`   UnitType: ${unitType}`);
        console.log(`${'='.repeat(60)}`);

        if (!orderId || !unitType) {
            return res.status(400).json({
                success: false,
                error: 'orderId and unitType are required'
            });
        }

        const query = `
            SELECT 
                id, username, brazer_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture,
                leak_testing_codes, approved_at, status
            FROM leak_testing_approval_records
            WHERE order_id = $1 AND unit_type = $2
            ORDER BY created_at DESC
            LIMIT 1
        `;

        const result = await pool.query(query, [orderId, unitType]);

        if (result.rows.length === 0) {
            console.log(`   ❌ No matching Leak Testing approval found`);
            return res.json({
                success: true,
                found: false,
                message: 'No Leak Testing approval record found'
            });
        }

        const record = result.rows[0];
        console.log(`   ✅ Found Leak Testing approval: ID ${record.id}, Status: ${record.status}`);

        // APPROVAL-ONLY FORWARD FLOW: Filter to only approved codes
        const allCodes = record.leak_testing_codes || [];
        const approvedCodes = filterApprovedCodes(allCodes);
        const approvedCount = approvedCodes.length;
        
        console.log(`   📊 Total Leak Testing codes: ${allCodes.length}, Approved: ${approvedCount}`);

        res.json({
            success: true,
            found: true,
            data: {
                id: record.id,
                username: record.username,
                modelNumber: record.model_number,
                quantity: record.quantity,
                dateManufacture: record.date_manufacture,
                orderId: record.order_id,
                leakTestingOperatorCodes: approvedCodes, // Only approved codes
                allLeakTestingOperatorCodes: allCodes, // Full list for the owner to see
                approvedCount: approvedCount, // Count of approved codes for next operator
                approvedAt: record.approved_at,
                operatorNo: record.operator_no,
                unitType: record.unit_type,
                status: record.status
            }
        });

    } catch (error) {
        console.error('Error looking up Leak Testing approval:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup Leak Testing approval',
            details: error.message
        });
    }
});

// Save Packer Approval (for Packer workflow)
app.post('/api/workflow/packer-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 PACKER APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);

        const {
            username,
            leakTestingApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber,
            quantity,
            dateManufacture,
            packingType,
            packerCodes,
            approvedAt,
            status
        } = req.body;

        if (!username || !leakTestingApprovalId || !operatorNo || !orderId || !packerCodes) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        // Create Packer approval records table
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS packer_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                leak_testing_approval_id INTEGER NOT NULL,
                operator_no VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                model_number VARCHAR(100),
                quantity INTEGER,
                date_manufacture DATE,
                packing_type VARCHAR(100),
                packer_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                status VARCHAR(50) DEFAULT 'approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;

        await safeQuery(createTableQuery);

        // Insert Packer approval data
        const insertQuery = `
            INSERT INTO packer_approval_records (
                username, leak_testing_approval_id, operator_no, unit_type, order_id,
                model_number, quantity, date_manufacture, packing_type,
                packer_codes, approved_at, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            RETURNING *
        `;

        const values = [
            username,
            leakTestingApprovalId,
            operatorNo,
            unitType,
            orderId,
            modelNumber || null,
            quantity ? parseInt(quantity) : null,
            dateManufacture || null,
            packingType || null,
            JSON.stringify(packerCodes),
            approvedAt || new Date().toISOString(),
            status || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ PACKER APPROVAL SAVED: ID ${result.rows[0].id}`);

        // Best-effort: keep a fast lookup index for barcode scanners (/product/:code).
        try {
            const row = result.rows[0];
            const normalizedCodes = normalizeOperatorCodesArray(row.packer_codes);
            for (const item of normalizedCodes) {
                await upsertSerialScanRecord({
                    operatorCode: item.code,
                    serialNumber: null,
                    modelNumber: row.model_number || modelNumber || null,
                    manufacturingDate: row.date_manufacture || dateManufacture || null,
                    orderId: row.order_id || orderId || null,
                    unitType: row.unit_type || unitType || null,
                    certifiedBy: row.username || username || row.operator_no || operatorNo || 'Packer',
                    certificationStatus: item.status || row.status || status || 'approved',
                    approvedAt: row.approved_at || approvedAt || null
                });
            }
        } catch (indexErr) {
            console.error('serial_scan_records upsert failed (packer approval):', indexErr.message);
        }

        res.status(201).json({
            success: true,
            message: 'Packer approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving Packer approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Packer approval data',
            details: error.message
        });
    }
});

// Lookup Packer Approval by Order ID (for Inspector / downstream verification)
app.get('/api/workflow/packer-approval/by-order', async (req, res) => {
    try {
        const { unitType, orderId } = req.query;

        if (!orderId) {
            return res.status(400).json({
                success: false,
                error: 'Order ID is required'
            });
        }

        const query = `
            SELECT * FROM packer_approval_records
            WHERE order_id = $1 AND unit_type = $2
            ORDER BY created_at DESC
            LIMIT 1
        `;

        const result = await pool.query(query, [orderId, unitType || 'heat-exchanger']);

        if (result.rows.length === 0) {
            return res.json({
                success: true,
                found: false,
                message: 'No Packer approval record found'
            });
        }

        const record = result.rows[0];

        // APPROVAL-ONLY FORWARD FLOW: Filter to only approved codes
        const allCodes = record.packer_codes || [];
        const approvedCodes = filterApprovedCodes(allCodes);
        const approvedCount = approvedCodes.length;
        const rejectedCount = countRejectedCodes(allCodes);
        const hasRejectedCodes = rejectedCount > 0;

        res.json({
            success: true,
            found: true,
            data: {
                id: record.id,
                username: record.username,
                leakTestingApprovalId: record.leak_testing_approval_id,
                modelNumber: record.model_number,
                quantity: record.quantity,
                dateManufacture: record.date_manufacture,
                orderId: record.order_id,
                packingType: record.packing_type,
                packerCodes: approvedCodes, // Only approved codes
                allPackerCodes: allCodes, // Full list for the owner to see
                approvedCount: approvedCount, // Count of approved codes for Inspector
                rejectedCount: rejectedCount, // Count of rejected codes
                hasRejectedCodes: hasRejectedCodes, // Flag for Inspector blocking
                approvedAt: record.approved_at,
                operatorNo: record.operator_no,
                unitType: record.unit_type,
                status: record.status
            }
        });

    } catch (error) {
        console.error('Error looking up Packer approval by order:', error);

        if (error.code === '42P01') {
            return res.json({
                success: true,
                found: false,
                message: 'No Packer approval records exist yet'
            });
        }

        res.status(500).json({
            success: false,
            error: 'Failed to lookup Packer approval',
            details: error.message
        });
    }
});

// Inspector PID Stage record (Reject tracking)
app.post('/api/workflow/inspector-pid-stage', async (req, res) => {
    try {
        const { username, unitType, orderId, pidStage, pidStagePacking, status, serialNumber } = req.body;

        if (!username || !unitType || !orderId || !status) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS inspector_pid_stage_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                unit_type VARCHAR(50) NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                pid_stage VARCHAR(255),
                pid_stage_packing VARCHAR(100),
                status VARCHAR(50) NOT NULL,
                serial_number VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;

        await safeQuery(createTableQuery);

        // Migration: add serial_number column for older databases
        await safeQuery('ALTER TABLE inspector_pid_stage_records ADD COLUMN IF NOT EXISTS serial_number VARCHAR(50)');
        await safeQuery('ALTER TABLE inspector_pid_stage_records ADD COLUMN IF NOT EXISTS pid_stage VARCHAR(255)');

        const insertQuery = `
            INSERT INTO inspector_pid_stage_records (
                username, unit_type, order_id, pid_stage, pid_stage_packing, status, serial_number
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *
        `;

        const values = [
            username,
            unitType,
            orderId,
            pidStage || null,
            pidStagePacking || null,
            String(status).toLowerCase().trim(),
            serialNumber || null
        ];

        const result = await pool.query(insertQuery, values);

        // Also update the main entry table with pid_stage and pid_stage_packing
        let updateTableName = null;
        if (unitType === 'Heat Exchanger') {
            updateTableName = 'heat_exchanger_entries';
        } else if (unitType === 'Condensing Unit') {
            updateTableName = 'condensing_unit_entries';
        } else if (unitType === 'Evaporator Unit') {
            updateTableName = 'evaporator_unit_entries';
        }

        if (updateTableName) {
            // Use Inspector username for pid_stage (who did inspection), and their input for pid_stage_packing
            const updateQuery = `
                UPDATE ${updateTableName}
                SET pid_stage = $1, pid_stage_packing = $2
                WHERE order_id = $3
            `;
            await pool.query(updateQuery, [username, pidStagePacking || null, orderId]);
            console.log(`✅ Updated ${updateTableName} with pid_stage="${username}" and pid_stage_packing="${pidStagePacking}" for order_id: ${orderId}`);
        }

        res.status(201).json({
            success: true,
            message: 'Inspector PID stage record saved',
            data: result.rows[0]
        });
    } catch (error) {
        console.error('Error saving Inspector PID stage record:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Inspector PID stage record',
            details: error.message
        });
    }
});

// Save FP Approval for Condensing Unit
app.post('/api/condensing-unit/save-fp-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 CONDENSING UNIT FP APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);
        
        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            fpOperatorCodes,
            approvedAt,
            operatorNo,
            unitType,
            status
        } = req.body;

        // Validate required fields
        if (!username || !modelNumber || !quantity || !dateManufacture || !orderId || !rmAluminiumDetails || !fpOperatorCodes) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        console.log(`\n📋 CONDENSING UNIT FP APPROVAL DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber}`);
        console.log(`   📅 Date: ${dateManufacture}`);
        console.log(`   📊 Quantity: ${quantity}`);
        console.log(`   🆔 Order ID: ${orderId}`);
        console.log(`   🔢 FP Codes Count: ${fpOperatorCodes.length}`);
        console.log(`   🔑 Operator No: ${operatorNo || 'N/A'}`);
        console.log(`   📋 Unit Type: ${unitType || 'condensing-unit'}`);
        console.log(`   ✅ Status: ${status || 'approved'}`);

        // Ensure fp_approval_records table exists with extended columns
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS fp_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                rm_aluminium_details VARCHAR(255) NOT NULL,
                fp_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                operator_no VARCHAR(100),
                unit_type VARCHAR(50) DEFAULT 'condensing-unit',
                status VARCHAR(50) DEFAULT 'approved'
            );
        `;
        
        await safeQuery(createTableQuery);

        // Ensure extended columns exist
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS unit_type VARCHAR(50) DEFAULT \'heat-exchanger\'');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'approved\'');

        // Insert FP approval data
        const insertQuery = `
            INSERT INTO fp_approval_records (
                username, model_number, quantity, date_manufacture,
                order_id, rm_aluminium_details, fp_codes, approved_at,
                operator_no, unit_type, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            modelNumber,
            parseInt(quantity),
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            JSON.stringify(fpOperatorCodes),
            approvedAt || new Date().toISOString(),
            operatorNo || null,
            unitType || 'condensing-unit',
            status || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ CONDENSING UNIT FP APPROVAL SAVED: ID ${result.rows[0].id}`);
        console.log(`📊 Stored ${fpOperatorCodes.length} FP operator codes`);

        res.status(201).json({
            success: true,
            message: 'Condensing Unit FP approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving Condensing Unit FP approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Condensing Unit FP approval data',
            details: error.message
        });
    }
});

// Handle FP Rejection for Condensing Unit
app.post('/api/condensing-unit/fp-reject', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`❌ CONDENSING UNIT FP REJECTION REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);

        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            operatorNo,
            unitType
        } = req.body;

        if (!username) {
            return res.status(400).json({
                success: false,
                error: 'Username is required'
            });
        }

        console.log(`\n📋 CONDENSING UNIT FP REJECTION DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber || 'N/A'}`);
        console.log(`   📅 Date: ${dateManufacture || 'N/A'}`);
        console.log(`   📊 Quantity: ${quantity || 0}`);
        console.log(`   🆔 Order ID: ${orderId || 'N/A'}`);
        console.log(`   🔑 Operator No: ${operatorNo || 'N/A'}`);
        console.log(`   📋 Unit Type: ${unitType || 'condensing-unit'}`);
        console.log(`   ❌ Status: REJECTED`);

        // Ensure fp_approval_records table exists
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS fp_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                rm_aluminium_details VARCHAR(255) NOT NULL,
                fp_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                operator_no VARCHAR(100),
                unit_type VARCHAR(50) DEFAULT 'condensing-unit',
                status VARCHAR(50) DEFAULT 'approved'
            );
        `;

        await safeQuery(createTableQuery);

        // Ensure extended columns exist
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS unit_type VARCHAR(50) DEFAULT \'heat-exchanger\'');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'approved\'');

        const insertQuery = `
            INSERT INTO fp_approval_records (
                username, model_number, quantity, date_manufacture,
                order_id, rm_aluminium_details, fp_codes, approved_at,
                operator_no, unit_type, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            modelNumber || '',
            parseInt(quantity) || 0,
            dateManufacture || new Date().toISOString().split('T')[0],
            orderId || '',
            rmAluminiumDetails || 'REJECTED',
            JSON.stringify([]),
            new Date().toISOString(),
            operatorNo || null,
            unitType || 'condensing-unit',
            'rejected'
        ];

        const result = await pool.query(insertQuery, values);

        console.log(`❌ CONDENSING UNIT FP REJECTION SAVED: ID ${result.rows[0].id}`);
        console.log(`📊 Status confirmed as: ${result.rows[0].status}`);

        res.status(201).json({
            success: true,
            message: 'Condensing Unit FP rejection saved successfully',
            data: result.rows[0]
        });
    } catch (error) {
        console.error('Error saving Condensing Unit FP rejection:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Condensing Unit FP rejection',
            details: error.message
        });
    }
});

// Save FP Approval for Evaporator Unit
app.post('/api/evaporator-unit/save-fp-approval', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 EVAPORATOR UNIT FP APPROVAL DATA REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);
        
        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            fpOperatorCodes,
            approvedAt,
            operatorNo,
            unitType,
            status
        } = req.body;

        // Validate required fields
        if (!username || !modelNumber || !quantity || !dateManufacture || !orderId || !rmAluminiumDetails || !fpOperatorCodes) {
            return res.status(400).json({
                success: false,
                error: 'All required fields must be provided'
            });
        }

        console.log(`\n📋 EVAPORATOR UNIT FP APPROVAL DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber}`);
        console.log(`   📅 Date: ${dateManufacture}`);
        console.log(`   📊 Quantity: ${quantity}`);
        console.log(`   🆔 Order ID: ${orderId}`);
        console.log(`   🔢 FP Codes Count: ${fpOperatorCodes.length}`);
        console.log(`   🔑 Operator No: ${operatorNo || 'N/A'}`);
        console.log(`   📋 Unit Type: ${unitType || 'evaporator-unit'}`);
        console.log(`   ✅ Status: ${status || 'approved'}`);

        // Ensure fp_approval_records table exists with extended columns
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS fp_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                rm_aluminium_details VARCHAR(255) NOT NULL,
                fp_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                operator_no VARCHAR(100),
                unit_type VARCHAR(50) DEFAULT 'evaporator-unit',
                status VARCHAR(50) DEFAULT 'approved'
            );
        `;
        
        await safeQuery(createTableQuery);

        // Ensure extended columns exist
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS unit_type VARCHAR(50) DEFAULT \'heat-exchanger\'');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'approved\'');

        // Insert FP approval data
        const insertQuery = `
            INSERT INTO fp_approval_records (
                username, model_number, quantity, date_manufacture,
                order_id, rm_aluminium_details, fp_codes, approved_at,
                operator_no, unit_type, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            modelNumber,
            parseInt(quantity),
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            JSON.stringify(fpOperatorCodes),
            approvedAt || new Date().toISOString(),
            operatorNo || null,
            unitType || 'evaporator-unit',
            status || 'approved'
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ EVAPORATOR UNIT FP APPROVAL SAVED: ID ${result.rows[0].id}`);
        console.log(`📊 Stored ${fpOperatorCodes.length} FP operator codes`);

        res.status(201).json({
            success: true,
            message: 'Evaporator Unit FP approval data saved successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving Evaporator Unit FP approval data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Evaporator Unit FP approval data',
            details: error.message
        });
    }
});

// Handle FP Rejection for Evaporator Unit
app.post('/api/evaporator-unit/fp-reject', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`❌ EVAPORATOR UNIT FP REJECTION REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);

        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            operatorNo,
            unitType
        } = req.body;

        if (!username) {
            return res.status(400).json({
                success: false,
                error: 'Username is required'
            });
        }

        console.log(`\n📋 EVAPORATOR UNIT FP REJECTION DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber || 'N/A'}`);
        console.log(`   📅 Date: ${dateManufacture || 'N/A'}`);
        console.log(`   📊 Quantity: ${quantity || 0}`);
        console.log(`   🆔 Order ID: ${orderId || 'N/A'}`);
        console.log(`   🔑 Operator No: ${operatorNo || 'N/A'}`);
        console.log(`   📋 Unit Type: ${unitType || 'evaporator-unit'}`);
        console.log(`   ❌ Status: REJECTED`);

        // Ensure fp_approval_records table exists
        const createTableQuery = `
            CREATE TABLE IF NOT EXISTS fp_approval_records (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                model_number VARCHAR(100) NOT NULL,
                quantity INTEGER NOT NULL,
                date_manufacture DATE NOT NULL,
                order_id VARCHAR(100) NOT NULL,
                rm_aluminium_details VARCHAR(255) NOT NULL,
                fp_codes JSONB NOT NULL,
                approved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                operator_no VARCHAR(100),
                unit_type VARCHAR(50) DEFAULT 'evaporator-unit',
                status VARCHAR(50) DEFAULT 'approved'
            );
        `;

        await safeQuery(createTableQuery);

        // Ensure extended columns exist
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS operator_no VARCHAR(100)');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS unit_type VARCHAR(50) DEFAULT \'heat-exchanger\'');
        await safeQuery('ALTER TABLE fp_approval_records ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'approved\'');

        const insertQuery = `
            INSERT INTO fp_approval_records (
                username, model_number, quantity, date_manufacture,
                order_id, rm_aluminium_details, fp_codes, approved_at,
                operator_no, unit_type, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `;

        const values = [
            username,
            modelNumber || '',
            parseInt(quantity) || 0,
            dateManufacture || new Date().toISOString().split('T')[0],
            orderId || '',
            rmAluminiumDetails || 'REJECTED',
            JSON.stringify([]),
            new Date().toISOString(),
            operatorNo || null,
            unitType || 'evaporator-unit',
            'rejected'
        ];

        const result = await pool.query(insertQuery, values);

        console.log(`❌ EVAPORATOR UNIT FP REJECTION SAVED: ID ${result.rows[0].id}`);
        console.log(`📊 Status confirmed as: ${result.rows[0].status}`);

        res.status(201).json({
            success: true,
            message: 'Evaporator Unit FP rejection saved successfully',
            data: result.rows[0]
        });
    } catch (error) {
        console.error('Error saving Evaporator Unit FP rejection:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save Evaporator Unit FP rejection',
            details: error.message
        });
    }
});

// Get Operator Info by Username (helper for HPB workflow)
app.get('/api/operator/info/:username', async (req, res) => {
    try {
        const { username } = req.params;

        const query = `
            SELECT id, username, operator_type, operator_no 
            FROM users 
            WHERE username = $1
        `;

        const result = await pool.query(query, [username]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Operator not found'
            });
        }

        const operator = result.rows[0];
        res.json({
            success: true,
            data: {
                id: operator.id,
                username: operator.username,
                operatorType: operator.operator_type,
                operatorNo: operator.operator_no
            }
        });

    } catch (error) {
        console.error('Error fetching operator info:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch operator info',
            details: error.message
        });
    }
});

// ==================== END HPB WORKFLOW API ====================

// Save Heat Exchanger Form Entry
app.post('/api/heat-exchanger/save', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 NEW ENTRY REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);
        console.log(`👤 Request from IP: ${req.ip || req.connection.remoteAddress}`);
        
        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            fpOperatorCode,
            rmCopperDetails,
            hpbOperatorCode,
            productCount,
            lacingOperatorCode,
            expansionOperatorCode,
            brazerName,
            leakTestingOperatorCode,
            packingType,
            packerName,
            pidStage,
            pidStagePacking
        } = req.body;

        // Validate required fields
        const missingFields = [];
        if (!username) missingFields.push('username');
        if (!modelNumber) missingFields.push('modelNumber');
        if (quantity === undefined || quantity === null || quantity === '') missingFields.push('quantity');
        if (!dateManufacture) missingFields.push('dateManufacture');
        if (!orderId) missingFields.push('orderId');
        if (!rmAluminiumDetails) missingFields.push('rmAluminiumDetails');
        if (!fpOperatorCode) missingFields.push('fpOperatorCode');
        if (!rmCopperDetails) missingFields.push('rmCopperDetails');
        if (!hpbOperatorCode) missingFields.push('hpbOperatorCode');
        if (productCount === undefined || productCount === null || productCount === '') missingFields.push('productCount');
        if (!lacingOperatorCode) missingFields.push('lacingOperatorCode');
        if (!expansionOperatorCode) missingFields.push('expansionOperatorCode');
        if (!brazerName) missingFields.push('brazerName');
        if (!leakTestingOperatorCode) missingFields.push('leakTestingOperatorCode');
        if (!packingType) missingFields.push('packingType');
        if (!packerName) missingFields.push('packerName');
        if (!pidStagePacking) missingFields.push('pidStagePacking');

        if (missingFields.length > 0) {
            return res.status(400).json({
                success: false,
                error: 'All form fields are required',
                missingFields
            });
        }

        // Inspector gate: block serial generation if Packer has rejected codes
        const packerGate = await enforceInspectorNotBlockedByPacker(orderId, 'heat-exchanger');
        if (!packerGate.allowed) {
            return res.status(403).json({
                success: false,
                error: packerGate.error,
                rejectedCount: packerGate.rejectedCount
            });
        }

        // Generate unique serial number automatically based on selected manufacture date
        console.log(`\n� REQUEST DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber}`);
        console.log(`   📅 Date: ${dateManufacture}`);
        console.log(`   📊 Quantity: ${quantity}`);
        
        const serialInfo = await generateSerialNumber(dateManufacture, quantity);
        const serialStartNumber = serialInfo.startSerialNumber;
        const serialEndNumber = serialInfo.endSerialNumber;
        const serialRange = serialInfo.serialRange;
        
        console.log(`💾 SAVING TO DATABASE (RANGE): ${serialRange}`);

        // Insert into database with auto-generated serial number
        // Note: also backfills legacy required columns for backward compatibility.
        const insertQuery = `
            INSERT INTO heat_exchanger_entries (
                username, model_number, quantity, date_manufacture,
                order_id,
                rm_aluminium_details, fp_operator_code, rm_copper_details, hpb_operator_code,
                product_count, lacing_operator_code, expansion_operator_code,
                leak_testing_operator_code, packer_name,
                pid_stage, pid_stage_packing,
                fp_operator, lacing_operator, expansion_operator, packer,
                rm_details, packing_type, brazer_name, leak_test_operator,
                serial_number,
                serial_end_number,
                serial_range
            ) VALUES (
                $1, $2, $3, $4,
                $5,
                $6, $7, $8, $9,
                $10, $11, $12,
                $13, $14,
                $15, $16,
                $17, $18, $19, $20,
                $21, $22, $23, $24,
                $25,
                $26,
                $27
            )
            RETURNING *
        `;

        const rmDetailsLegacy = `Aluminium: ${rmAluminiumDetails}; Copper: ${rmCopperDetails}`;

        const values = [
            username, modelNumber, quantity, dateManufacture,
            orderId,
            rmAluminiumDetails, fpOperatorCode, rmCopperDetails, hpbOperatorCode,
            productCount, lacingOperatorCode, expansionOperatorCode,
            leakTestingOperatorCode, packerName,
            (pidStage || null), pidStagePacking,
            fpOperatorCode, lacingOperatorCode, expansionOperatorCode, packerName,
            rmDetailsLegacy, packingType, brazerName, leakTestingOperatorCode,
            serialStartNumber,
            serialEndNumber,
            serialRange
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ SAVED TO DATABASE: ID ${result.rows[0].id}, Start: ${result.rows[0].serial_number}, End: ${result.rows[0].serial_end_number}`);
        console.log(`📊 Database now has this serial number permanently stored`);
        
        // Verification: Query to confirm what's actually in the database for this prefix
        const prefix = serialStartNumber.split('-')[0];
        const verifyQuery = `
            SELECT COUNT(*) as count,
                   MAX(COALESCE(serial_end_number, serial_number)) as latest
            FROM heat_exchanger_entries
            WHERE serial_number LIKE $1
        `;
        const verifyResult = await pool.query(verifyQuery, [`${prefix}-%`]);
        console.log(`🔍 VERIFICATION: Database now has ${verifyResult.rows[0].count} serial(s) with prefix ${prefix}`);
        console.log(`🔍 Latest serial in DB: ${verifyResult.rows[0].latest}\n`);

        res.status(201).json({
            success: true,
            message: 'Form data saved successfully',
            serialNumber: serialStartNumber, // Backward-compatible: start serial
            serialEndNumber: serialEndNumber,
            serialRange: serialRange,
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving form data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save form data',
            details: error.message
        });
    }
});

// Get all entries for a specific user (public endpoint)
app.get('/api/heat-exchanger/entries/:username', async (req, res) => {
    try {
        const { username } = req.params;

        console.log(`📊 Fetching entries for user: ${username}`);

        const query = `
            SELECT * FROM heat_exchanger_entries 
            WHERE username = $1 
            ORDER BY created_at DESC
        `;

        const result = await pool.query(query, [username]);

        console.log(`✅ Found ${result.rows.length} entries for ${username}`);

        res.json({
            success: true,
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error('Error fetching entries:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch entries'
        });
    }
});

// Get authenticated user's entries (protected endpoint)
app.get('/api/heat-exchanger/my-entries', verifyUserToken, async (req, res) => {
    try {
        const username = req.user.username;

        console.log(`📊 Fetching entries for authenticated user: ${username}`);

        const query = `
            SELECT * FROM heat_exchanger_entries 
            WHERE username = $1 
            ORDER BY created_at DESC
        `;

        const result = await pool.query(query, [username]);

        console.log(`✅ Found ${result.rows.length} entries for ${username}`);

        res.json({
            success: true,
            count: result.rows.length,
            username: username,
            data: result.rows
        });

    } catch (error) {
        console.error('Error fetching authenticated user entries:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch entries'
        });
    }
});

// ==================== CONDENSING UNIT ENDPOINTS ====================

// Save condensing unit entry
app.post('/api/condensing-unit/save', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 NEW CONDENSING UNIT ENTRY REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);
        console.log(`👤 Request from IP: ${req.ip || req.connection.remoteAddress}`);
        console.log(`📦 Request body:`, JSON.stringify(req.body, null, 2));
        
        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            fpOperatorCode,
            rmCopperDetails,
            hpbOperatorCode,
            productCount,
            lacingOperatorCode,
            expansionOperatorCode,
            brazerName,
            leakTestingOperatorCode,
            packingType,
            packerName,
            pidStage,
            pidStagePacking
        } = req.body;

        // Validate required fields
        const missingFields = [];
        if (!username) missingFields.push('username');
        if (!modelNumber) missingFields.push('modelNumber');
        if (quantity === undefined || quantity === null || quantity === '') missingFields.push('quantity');
        if (!dateManufacture) missingFields.push('dateManufacture');
        if (!orderId) missingFields.push('orderId');
        if (!rmAluminiumDetails) missingFields.push('rmAluminiumDetails');
        if (!fpOperatorCode) missingFields.push('fpOperatorCode');
        if (!rmCopperDetails) missingFields.push('rmCopperDetails');
        if (!hpbOperatorCode) missingFields.push('hpbOperatorCode');
        if (productCount === undefined || productCount === null || productCount === '') missingFields.push('productCount');
        if (!lacingOperatorCode) missingFields.push('lacingOperatorCode');
        if (!expansionOperatorCode) missingFields.push('expansionOperatorCode');
        if (!brazerName) missingFields.push('brazerName');
        if (!leakTestingOperatorCode) missingFields.push('leakTestingOperatorCode');
        if (!packingType) missingFields.push('packingType');
        if (!packerName) missingFields.push('packerName');
        if (!pidStagePacking) missingFields.push('pidStagePacking');
        
        if (missingFields.length > 0) {
            console.error(`❌ Missing required fields:`, missingFields);
            return res.status(400).json({
                success: false,
                error: 'All form fields are required',
                missingFields: missingFields
            });
        }

        // Inspector gate: block serial generation if Packer has rejected codes
        const packerGate = await enforceInspectorNotBlockedByPacker(orderId, 'condensing-unit');
        if (!packerGate.allowed) {
            return res.status(403).json({
                success: false,
                error: packerGate.error,
                rejectedCount: packerGate.rejectedCount
            });
        }

        // Generate unique serial number automatically based on selected manufacture date
        console.log(`\n📋 REQUEST DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber}`);
        console.log(`   📅 Date: ${dateManufacture}`);
        console.log(`   📊 Quantity: ${quantity}`);
        
        const serialInfo = await generateGlobalSerialRange(dateManufacture, 'condensing-unit', quantity);
        const serialStartNumber = serialInfo.startSerialNumber;
        const serialEndNumber = serialInfo.endSerialNumber;
        const serialRange = serialInfo.serialRange;
        
        console.log(`💾 SAVING TO DATABASE (RANGE): ${serialRange}`);

        // Insert into database with auto-generated serial number
        const insertQuery = `
            INSERT INTO condensing_unit_entries (
                username, model_number, quantity, date_manufacture,
                order_id,
                rm_aluminium_details, fp_operator_code, rm_copper_details, hpb_operator_code,
                product_count, lacing_operator_code, expansion_operator_code,
                brazer_name, leak_testing_operator_code,
                packing_type, packer_name,
                pid_stage, pid_stage_packing,
                serial_number,
                serial_end_number,
                serial_range
            ) VALUES (
                $1, $2, $3, $4,
                $5,
                $6, $7, $8, $9,
                $10, $11, $12,
                $13, $14,
                $15, $16,
                $17, $18,
                $19,
                $20,
                $21
            )
            RETURNING *
        `;

        const values = [
            username, modelNumber, quantity, dateManufacture,
            orderId,
            rmAluminiumDetails, fpOperatorCode, rmCopperDetails, hpbOperatorCode,
            productCount, lacingOperatorCode, expansionOperatorCode,
            brazerName, leakTestingOperatorCode,
            packingType, packerName,
            (pidStage || null), pidStagePacking,
            serialStartNumber,
            serialEndNumber,
            serialRange
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ SAVED TO DATABASE: ID ${result.rows[0].id}, Start: ${result.rows[0].serial_number}, End: ${result.rows[0].serial_end_number}`);
        console.log(`📊 Database now has this serial number permanently stored`);
        
        // Verification: Query to confirm what's actually in the database for this prefix
        const prefix = serialStartNumber.split('-')[0];
        const verifyQuery = `
            SELECT COUNT(*) as count,
                   MAX(COALESCE(serial_end_number, serial_number)) as latest
            FROM condensing_unit_entries
            WHERE serial_number LIKE $1
        `;
        const verifyResult = await pool.query(verifyQuery, [`${prefix}-%`]);
        console.log(`🔍 VERIFICATION: Database now has ${verifyResult.rows[0].count} serial(s) with prefix ${prefix}`);
        console.log(`🔍 Latest serial in DB: ${verifyResult.rows[0].latest}\n`);

        res.status(201).json({
            success: true,
            message: 'Condensing Unit data saved successfully',
            serialNumber: serialStartNumber,
            serialEndNumber: serialEndNumber,
            serialRange: serialRange,
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving condensing unit data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save condensing unit data',
            details: error.message
        });
    }
});

// Get all condensing unit entries for a specific user
app.get('/api/condensing-unit/entries/:username', async (req, res) => {
    try {
        const { username } = req.params;

        console.log(`📊 Fetching condensing unit entries for user: ${username}`);

        const query = `
            SELECT * FROM condensing_unit_entries 
            WHERE username = $1 
            ORDER BY created_at DESC
        `;

        const result = await pool.query(query, [username]);

        console.log(`✅ Found ${result.rows.length} condensing unit entries for ${username}`);

        res.json({
            success: true,
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error('Error fetching condensing unit entries:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch condensing unit entries'
        });
    }
});

// Get condensing unit entries for authenticated user (with token)
app.get('/api/condensing-unit/my-entries', verifyUserToken, async (req, res) => {
    try {
        const username = req.user.username;

        console.log(`📊 Fetching condensing unit entries for authenticated user: ${username}`);

        const query = `
            SELECT * FROM condensing_unit_entries 
            WHERE username = $1 
            ORDER BY created_at DESC
        `;

        const result = await pool.query(query, [username]);

        console.log(`✅ Found ${result.rows.length} condensing unit entries for ${username}`);

        res.json({
            success: true,
            count: result.rows.length,
            username: username,
            data: result.rows
        });

    } catch (error) {
        console.error('Error fetching authenticated user condensing unit entries:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch condensing unit entries'
        });
    }
});

// ==================== EVAPORATOR UNIT ENDPOINTS ====================

// Save evaporator unit entry
app.post('/api/evaporator-unit/save', async (req, res) => {
    try {
        console.log(`\n${'='.repeat(60)}`);
        console.log(`📝 NEW EVAPORATOR UNIT ENTRY REQUEST RECEIVED`);
        console.log(`${'='.repeat(60)}`);
        console.log(`⏰ Timestamp: ${new Date().toISOString()}`);
        console.log(`👤 Request from IP: ${req.ip || req.connection.remoteAddress}`);
        
        const {
            username,
            modelNumber,
            quantity,
            dateManufacture,
            orderId,
            rmAluminiumDetails,
            fpOperatorCode,
            rmCopperDetails,
            hpbOperatorCode,
            productCount,
            lacingOperatorCode,
            expansionOperatorCode,
            brazerName,
            leakTestingOperatorCode,
            packingType,
            packerName,
            pidStage,
            pidStagePacking
        } = req.body;

        // Validate required fields
        const missingFields = [];
        if (!username) missingFields.push('username');
        if (!modelNumber) missingFields.push('modelNumber');
        if (quantity === undefined || quantity === null || quantity === '') missingFields.push('quantity');
        if (!dateManufacture) missingFields.push('dateManufacture');
        if (!orderId) missingFields.push('orderId');
        if (!rmAluminiumDetails) missingFields.push('rmAluminiumDetails');
        if (!fpOperatorCode) missingFields.push('fpOperatorCode');
        if (!rmCopperDetails) missingFields.push('rmCopperDetails');
        if (!hpbOperatorCode) missingFields.push('hpbOperatorCode');
        if (productCount === undefined || productCount === null || productCount === '') missingFields.push('productCount');
        if (!lacingOperatorCode) missingFields.push('lacingOperatorCode');
        if (!expansionOperatorCode) missingFields.push('expansionOperatorCode');
        if (!brazerName) missingFields.push('brazerName');
        if (!leakTestingOperatorCode) missingFields.push('leakTestingOperatorCode');
        if (!packingType) missingFields.push('packingType');
        if (!packerName) missingFields.push('packerName');
        if (!pidStagePacking) missingFields.push('pidStagePacking');

        if (missingFields.length > 0) {
            return res.status(400).json({
                success: false,
                error: 'All form fields are required',
                missingFields
            });
        }

        // Inspector gate: block serial generation if Packer has rejected codes
        const packerGate = await enforceInspectorNotBlockedByPacker(orderId, 'evaporator-unit');
        if (!packerGate.allowed) {
            return res.status(403).json({
                success: false,
                error: packerGate.error,
                rejectedCount: packerGate.rejectedCount
            });
        }

        // Generate unique serial number automatically based on selected manufacture date
        console.log(`\n📋 REQUEST DETAILS:`);
        console.log(`   👤 Username: ${username}`);
        console.log(`   📦 Model: ${modelNumber}`);
        console.log(`   📅 Date: ${dateManufacture}`);
        console.log(`   📊 Quantity: ${quantity}`);
        
        const serialInfo = await generateGlobalSerialRange(dateManufacture, 'evaporator-unit', quantity);
        const serialStartNumber = serialInfo.startSerialNumber;
        const serialEndNumber = serialInfo.endSerialNumber;
        const serialRange = serialInfo.serialRange;
        
        console.log(`💾 SAVING TO DATABASE (RANGE): ${serialRange}`);

        // Insert into database with auto-generated serial number
        const insertQuery = `
            INSERT INTO evaporator_unit_entries (
                username, model_number, quantity, date_manufacture,
                order_id,
                rm_aluminium_details, fp_operator_code, rm_copper_details, hpb_operator_code,
                product_count, lacing_operator_code, expansion_operator_code,
                brazer_name, leak_testing_operator_code,
                packing_type, packer_name,
                pid_stage, pid_stage_packing,
                serial_number,
                serial_end_number,
                serial_range
            ) VALUES (
                $1, $2, $3, $4,
                $5,
                $6, $7, $8, $9,
                $10, $11, $12,
                $13, $14,
                $15, $16,
                $17, $18,
                $19,
                $20,
                $21
            )
            RETURNING *
        `;

        const values = [
            username, modelNumber, quantity, dateManufacture,
            orderId,
            rmAluminiumDetails, fpOperatorCode, rmCopperDetails, hpbOperatorCode,
            productCount, lacingOperatorCode, expansionOperatorCode,
            brazerName, leakTestingOperatorCode,
            packingType, packerName,
            (pidStage || null), pidStagePacking,
            serialStartNumber,
            serialEndNumber,
            serialRange
        ];

        const result = await pool.query(insertQuery, values);
        
        console.log(`✅ SAVED TO DATABASE: ID ${result.rows[0].id}, Start: ${result.rows[0].serial_number}, End: ${result.rows[0].serial_end_number}`);
        console.log(`📊 Database now has this serial number permanently stored`);
        
        // Verification: Query to confirm what's actually in the database for this prefix
        const prefix = serialStartNumber.split('-')[0];
        const verifyQuery = `
            SELECT COUNT(*) as count,
                   MAX(COALESCE(serial_end_number, serial_number)) as latest
            FROM evaporator_unit_entries
            WHERE serial_number LIKE $1
        `;
        const verifyResult = await pool.query(verifyQuery, [`${prefix}-%`]);
        console.log(`🔍 VERIFICATION: Database now has ${verifyResult.rows[0].count} serial(s) with prefix ${prefix}`);
        console.log(`🔍 Latest serial in DB: ${verifyResult.rows[0].latest}\n`);

        res.status(201).json({
            success: true,
            message: 'Evaporator Unit data saved successfully',
            serialNumber: serialStartNumber,
            serialEndNumber: serialEndNumber,
            serialRange: serialRange,
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error saving evaporator unit data:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to save evaporator unit data',
            details: error.message
        });
    }
});

// Get all evaporator unit entries for a specific user
app.get('/api/evaporator-unit/entries/:username', async (req, res) => {
    try {
        const { username } = req.params;

        console.log(`📊 Fetching evaporator unit entries for user: ${username}`);

        const query = `
            SELECT * FROM evaporator_unit_entries 
            WHERE username = $1 
            ORDER BY created_at DESC
        `;

        const result = await pool.query(query, [username]);

        console.log(`✅ Found ${result.rows.length} evaporator unit entries for ${username}`);

        res.json({
            success: true,
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error('Error fetching evaporator unit entries:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch evaporator unit entries'
        });
    }
});

// Get evaporator unit entries for authenticated user (with token)
app.get('/api/evaporator-unit/my-entries', verifyUserToken, async (req, res) => {
    try {
        const username = req.user.username;

        console.log(`📊 Fetching evaporator unit entries for authenticated user: ${username}`);

        const query = `
            SELECT * FROM evaporator_unit_entries 
            WHERE username = $1 
            ORDER BY created_at DESC
        `;

        const result = await pool.query(query, [username]);

        console.log(`✅ Found ${result.rows.length} evaporator unit entries for ${username}`);

        res.json({
            success: true,
            count: result.rows.length,
            username: username,
            data: result.rows
        });

    } catch (error) {
        console.error('Error fetching authenticated user evaporator unit entries:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch evaporator unit entries'
        });
    }
});

// ==================== HEAT EXCHANGER ENDPOINTS (CONTINUED) ====================

// Update serial number for an entry
app.put('/api/heat-exchanger/update-serial/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { serialNumber } = req.body;

        if (!serialNumber) {
            return res.status(400).json({
                success: false,
                error: 'Serial number is required'
            });
        }

        const updateQuery = `
            UPDATE heat_exchanger_entries 
            SET serial_number = $1 
            WHERE id = $2 
            RETURNING *
        `;

        const result = await pool.query(updateQuery, [serialNumber, id]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Entry not found'
            });
        }

        res.json({
            success: true,
            message: 'Serial number updated successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error updating serial number:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to update serial number'
        });
    }
});

// Get all history entries for admin (protected endpoint with pagination)
app.get('/api/admin/history', verifyAdminToken, async (req, res) => {
    try {
        // Pagination parameters
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 50; // Show 50 records per page
        const offset = (page - 1) * limit;
        
        // Search and filter parameters
        const searchTerm = req.query.search || '';
        const unitType = req.query.unitType || ''; // Filter by unit type
        
        console.log(`📊 Admin fetching history entries (Page ${page}, Limit ${limit}, Search: "${searchTerm}", Unit Type: "${unitType || 'All'}")`);

        let query, countQuery, queryParams;
        
        // Build WHERE clause conditions
        const whereConditions = [];
        const searchParams = [];
        let paramIndex = 1;
        
        // Add unit type filter if specified
        if (unitType) {
            whereConditions.push(`unit_type = $${paramIndex}`);
            searchParams.push(unitType);
            paramIndex++;
        }
        
        // Add search filter if specified
        if (searchTerm) {
            whereConditions.push(`(
                username ILIKE $${paramIndex} OR 
                model_number ILIKE $${paramIndex} OR 
                order_id ILIKE $${paramIndex} OR 
                serial_number ILIKE $${paramIndex} OR
                unit_type ILIKE $${paramIndex}
            )`);
            searchParams.push(`%${searchTerm}%`);
            paramIndex++;
        }
        
        const whereClause = whereConditions.length > 0 
            ? `WHERE ${whereConditions.join(' AND ')}` 
            : '';
        
        // Main query with UNION and dynamic WHERE clause
        query = `
            WITH all_entries AS (
                SELECT 
                    id, username, model_number, quantity, date_manufacture, order_id,
                    fp_operator, lacing_operator, expansion_operator, packer,
                    rm_details, packing_type, inspection_done_by, brazer_name,
                    leak_test_operator, serial_number, serial_end_number, serial_range, created_at,
                    'Heat Exchanger' as unit_type,
                    NULL as electrical_activity, NULL as leak_testing, NULL as fan_run_test,
                    NULL as inspected_by, NULL as packed_verified_by,
                    NULL as sheet_metal_assembly, NULL as electrical_connection,
                    NULL as heater_assembly, NULL as run_test_certified,
                    pid_stage, pid_stage_packing
                FROM heat_exchanger_entries
                UNION ALL
                SELECT 
                    id, username, model_number, quantity, date_manufacture, order_id,
                    NULL as fp_operator, NULL as lacing_operator, NULL as expansion_operator, NULL as packer,
                    NULL as rm_details, NULL as packing_type, NULL as inspection_done_by, NULL as brazer_name,
                    NULL as leak_test_operator, serial_number, serial_end_number, serial_range, created_at,
                    'Condensing Unit' as unit_type,
                    electrical_activity, leak_testing, fan_run_test,
                    inspected_by, packed_verified_by,
                    NULL as sheet_metal_assembly, NULL as electrical_connection,
                    NULL as heater_assembly, NULL as run_test_certified,
                    pid_stage, pid_stage_packing
                FROM condensing_unit_entries
                UNION ALL
                SELECT 
                    id, username, model_number, quantity, date_manufacture, order_id,
                    NULL as fp_operator, NULL as lacing_operator, NULL as expansion_operator, NULL as packer,
                    NULL as rm_details, NULL as packing_type, NULL as inspection_done_by, NULL as brazer_name,
                    NULL as leak_test_operator, serial_number, serial_end_number, serial_range, created_at,
                    'Evaporator Unit' as unit_type,
                    NULL as electrical_activity, NULL as leak_testing, NULL as fan_run_test,
                    NULL as inspected_by, NULL as packed_verified_by,
                    sheet_metal_assembly, electrical_connection,
                    heater_assembly, run_test_certified,
                    pid_stage, pid_stage_packing
                FROM evaporator_unit_entries
            )
            SELECT * FROM all_entries
            ${whereClause}
            ORDER BY created_at DESC
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
        `;
        
        // Count query with same WHERE clause
        countQuery = `
            WITH all_entries AS (
                SELECT id, username, model_number, order_id, serial_number, 'Heat Exchanger' as unit_type
                FROM heat_exchanger_entries
                UNION ALL
                SELECT id, username, model_number, order_id, serial_number, 'Condensing Unit' as unit_type
                FROM condensing_unit_entries
                UNION ALL
                SELECT id, username, model_number, order_id, serial_number, 'Evaporator Unit' as unit_type
                FROM evaporator_unit_entries
            )
            SELECT COUNT(*) FROM all_entries
            ${whereClause}
        `;
        
        // Add pagination parameters
        queryParams = [...searchParams, limit, offset];
        // Execute both queries with same parameters (except limit/offset for count query)
        const [dataResult, countResult] = await Promise.all([
            pool.query(query, queryParams),
            pool.query(countQuery, searchParams)
        ]);

        const totalRecords = parseInt(countResult.rows[0].count);
        const totalPages = Math.ceil(totalRecords / limit);

        console.log(`✅ Found ${dataResult.rows.length} entries from all units (Page ${page}/${totalPages}, Total: ${totalRecords})`);

        res.json({
            success: true,
            data: dataResult.rows,
            pagination: {
                currentPage: page,
                pageSize: limit,
                totalRecords: totalRecords,
                totalPages: totalPages,
                hasNextPage: page < totalPages,
                hasPreviousPage: page > 1
            }
        });

    } catch (error) {
        console.error('Error fetching all history entries:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch history entries'
        });
    }
});

// Admin-only: list currently rejected operator codes (DB-driven)
app.get('/api/admin/rejected-codes', verifyAdminToken, async (req, res) => {
    try {
        await ensureRejectedOperatorCodesTable();
        await backfillRejectedOperatorCodesIndexIfEmpty();

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
        const offset = (page - 1) * limit;

        const searchTerm = String(req.query.search || '').trim();
        const approvalType = String(req.query.approvalType || '').trim().toLowerCase();
        const unitType = String(req.query.unitType || '').trim();

        const where = [];
        const params = [];
        let i = 1;

        if (approvalType) {
            where.push(`approval_type = $${i}`);
            params.push(approvalType);
            i++;
        }
        if (unitType) {
            where.push(`unit_type = $${i}`);
            params.push(unitType);
            i++;
        }
        if (searchTerm) {
            where.push(`(
                code ILIKE $${i} OR
                order_id ILIKE $${i} OR
                model_number ILIKE $${i} OR
                username ILIKE $${i}
            )`);
            params.push(`%${searchTerm}%`);
            i++;
        }

        const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const dataQuery = `
            SELECT
                approval_type,
                approval_id,
                code,
                unit_type,
                order_id,
                model_number,
                username,
                operator_no,
                status_updated_at,
                created_at
            FROM rejected_operator_codes
            ${whereClause}
            ORDER BY status_updated_at DESC NULLS LAST, id DESC
            LIMIT $${i} OFFSET $${i + 1}
        `;

        const countQuery = `SELECT COUNT(*) FROM rejected_operator_codes ${whereClause}`;

        const [dataResult, countResult] = await Promise.all([
            pool.query(dataQuery, [...params, limit, offset]),
            pool.query(countQuery, params)
        ]);

        const totalRecords = parseInt(countResult.rows[0].count);
        const totalPages = Math.max(1, Math.ceil(totalRecords / limit));

        res.json({
            success: true,
            data: dataResult.rows,
            pagination: {
                currentPage: page,
                pageSize: limit,
                totalRecords,
                totalPages,
                hasNextPage: page < totalPages,
                hasPreviousPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching rejected operator codes:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch rejected codes',
            details: error.message
        });
    }
});

// ========================================
// MODEL NUMBERS API
// ========================================

// Add new model number (protected - admin only)
app.post('/api/model-numbers', verifyAdminToken, async (req, res) => {
    try {
        const { modelNumber } = req.body;

        if (!modelNumber || !modelNumber.trim()) {
            return res.status(400).json({
                success: false,
                error: 'Model number is required'
            });
        }

        const trimmedModelNumber = modelNumber.trim();

        // Check if model number already exists
        const checkQuery = 'SELECT * FROM model_numbers WHERE model_number = $1';
        const existingModel = await pool.query(checkQuery, [trimmedModelNumber]);

        if (existingModel.rows.length > 0) {
            return res.status(409).json({
                success: false,
                error: 'Model number already exists'
            });
        }

        // Insert new model number
        const insertQuery = `
            INSERT INTO model_numbers (model_number) 
            VALUES ($1) 
            RETURNING *
        `;

        const result = await pool.query(insertQuery, [trimmedModelNumber]);

        console.log(`✅ Model number added: ${trimmedModelNumber}`);

        res.status(201).json({
            success: true,
            message: 'Model number added successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error adding model number:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to add model number',
            details: error.message
        });
    }
});

// Get all model numbers (public endpoint - accessible to both admin and users)
app.get('/api/model-numbers', async (req, res) => {
    try {
        const query = `
            SELECT * FROM model_numbers 
            ORDER BY created_at DESC
        `;

        const result = await pool.query(query);

        console.log(`✅ Retrieved ${result.rows.length} model numbers`);

        res.json({
            success: true,
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error('Error fetching model numbers:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch model numbers'
        });
    }
});

// Update model number (protected - admin only)
app.put('/api/model-numbers/:id', verifyAdminToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { modelNumber } = req.body;

        if (!modelNumber || !modelNumber.trim()) {
            return res.status(400).json({
                success: false,
                error: 'Model number is required'
            });
        }

        const trimmedModelNumber = modelNumber.trim();

        // Check if new model number already exists (excluding current record)
        const checkQuery = 'SELECT * FROM model_numbers WHERE model_number = $1 AND id != $2';
        const existingModel = await pool.query(checkQuery, [trimmedModelNumber, id]);

        if (existingModel.rows.length > 0) {
            return res.status(409).json({
                success: false,
                error: 'Model number already exists'
            });
        }

        // Update model number
        const updateQuery = `
            UPDATE model_numbers 
            SET model_number = $1, updated_at = CURRENT_TIMESTAMP 
            WHERE id = $2 
            RETURNING *
        `;

        const result = await pool.query(updateQuery, [trimmedModelNumber, id]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Model number not found'
            });
        }

        console.log(`✅ Model number updated: ${trimmedModelNumber}`);

        res.json({
            success: true,
            message: 'Model number updated successfully',
            modelNumber: result.rows[0]
        });

    } catch (error) {
        console.error('Error updating model number:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to update model number',
            details: error.message
        });
    }
});

// Delete model number (protected - admin only)
app.delete('/api/model-numbers/:id', verifyAdminToken, async (req, res) => {
    try {
        const { id } = req.params;

        const deleteQuery = 'DELETE FROM model_numbers WHERE id = $1 RETURNING *';
        const result = await pool.query(deleteQuery, [id]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Model number not found'
            });
        }

        console.log(`✅ Model number deleted: ${result.rows[0].model_number}`);

        res.json({
            success: true,
            message: 'Model number deleted successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Error deleting model number:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete model number'
        });
    }
});

// Health check endpoint
app.get('/api/health', async (req, res) => {
    try {
        const result = await pool.query('SELECT NOW()');
        res.json({
            success: true,
            status: 'healthy',
            database: 'connected',
            timestamp: result.rows[0].now
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            status: 'unhealthy',
            database: 'disconnected',
            error: error.message
        });
    }
});

// ========================================
// OPERATOR CODE STATUS UPDATE API (PER-CODE APPROVAL/REJECTION)
// ========================================

// Update individual operator code status within a workflow approval record
// This allows setting ✔ (approved) or ❌ (rejected) status per generated code
app.post('/api/workflow/update-code-status', async (req, res) => {
    try {
        const { approvalType, approvalId, codeIndex, codeValue, newStatus } = req.body;

        console.log(`\n${'='.repeat(60)}`);
        console.log(`🔄 UPDATE INDIVIDUAL CODE STATUS`);
        console.log(`${'='.repeat(60)}`);
        console.log(`   Approval Type: ${approvalType}`);
        console.log(`   Approval ID: ${approvalId}`);
        console.log(`   Code Index: ${codeIndex}`);
        console.log(`   Code Value: ${codeValue}`);
        console.log(`   New Status: ${newStatus}`);

        if (!approvalType || !approvalId || codeIndex === undefined || !newStatus) {
            return res.status(400).json({
                success: false,
                error: 'Missing required fields: approvalType, approvalId, codeIndex, newStatus'
            });
        }

        // Normalize status
        const normalizedStatus = newStatus.toLowerCase().trim();
        if (!['approved', 'rejected'].includes(normalizedStatus)) {
            return res.status(400).json({
                success: false,
                error: 'Status must be either "approved" or "rejected"'
            });
        }

        // Map approval type to table and column
        const tableMap = {
            'fp': { table: 'fp_approval_records', column: 'fp_codes' },
            'hpb': { table: 'hpb_approval_records', column: 'hpb_codes' },
            'lacing': { table: 'lacing_approval_records', column: 'lacing_codes' },
            'expansion': { table: 'expansion_approval_records', column: 'expansion_codes' },
            'brazer': { table: 'brazer_approval_records', column: 'brazer_codes' },
            'leak_testing': { table: 'leak_testing_approval_records', column: 'leak_testing_codes' },
            'packer': { table: 'packer_approval_records', column: 'packer_codes' }
        };

        const mapping = tableMap[approvalType];
        if (!mapping) {
            return res.status(400).json({
                success: false,
                error: `Invalid approval type: ${approvalType}`
            });
        }

        // Fetch current codes array + metadata for rejected-codes dashboard
        const fetchQuery = `
            SELECT ${mapping.column}, status, username, model_number, order_id, unit_type, operator_no
            FROM ${mapping.table}
            WHERE id = $1
        `;
        const fetchResult = await pool.query(fetchQuery, [approvalId]);

        if (fetchResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: `Approval record not found: ${approvalType} ID ${approvalId}`
            });
        }

        const metaRow = fetchResult.rows[0];
        const existingStageStatus = String(metaRow.status || '').toLowerCase().trim() || 'approved';
        let codes = metaRow[mapping.column];
        // Handle if codes is stored as string
        if (typeof codes === 'string') {
            codes = JSON.parse(codes);
        }

        // Normalize legacy formats (e.g., string arrays) into { code, status }
        codes = normalizeOperatorCodesArray(codes);

        // Validate index
        if (codeIndex < 0 || codeIndex >= codes.length) {
            return res.status(400).json({
                success: false,
                error: `Invalid code index: ${codeIndex}. Array length: ${codes.length}`
            });
        }

        // Update the status for the specific code
        if (!codes[codeIndex] || typeof codes[codeIndex] !== 'object') {
            codes[codeIndex] = { code: String(codes[codeIndex] || '') };
        }
        codes[codeIndex].status = normalizedStatus;
        codes[codeIndex].statusUpdatedAt = new Date().toISOString();

        // IMPORTANT: Stage-level workflow status should NOT flip based on per-code rejections.
        // It represents the operator's approve/reject decision for the stage, not code-level QA.
        const updateQuery = `UPDATE ${mapping.table} SET ${mapping.column} = $1 WHERE id = $2 RETURNING *`;
        const updateResult = await pool.query(updateQuery, [JSON.stringify(codes), approvalId]);

        // Sync rejected codes index (best-effort; don't block operator flow)
        try {
            await syncRejectedOperatorCodesIndex({
                approvalType,
                approvalId,
                meta: metaRow,
                updates: [{
                    code: codes[codeIndex]?.code,
                    status: normalizedStatus,
                    statusUpdatedAt: codes[codeIndex]?.statusUpdatedAt
                }]
            });
        } catch (syncErr) {
            console.error('Rejected codes index sync failed (single update):', syncErr);
        }

        console.log(`✅ Code status updated successfully`);
        console.log(`   Code: ${codeValue || codes[codeIndex].code}`);
        console.log(`   New Status: ${normalizedStatus}`);

        res.json({
            success: true,
            message: 'Code status updated successfully',
            data: {
                approvalType,
                approvalId,
                codeIndex,
                codeValue: (codes[codeIndex] && typeof codes[codeIndex] === 'object') ? codes[codeIndex].code : String(codes[codeIndex] || ''),
                newStatus: normalizedStatus,
                stageStatus: existingStageStatus,
                updatedCodes: codes
            }
        });

    } catch (error) {
        console.error('Error updating code status:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to update code status',
            details: error.message
        });
    }
});

// Bulk update multiple code statuses at once (for "Save All" functionality)
app.get('/api/workflow/approval-codes/:approvalType/:approvalId', async (req, res) => {
    try {
        const { approvalType, approvalId } = req.params;
        const onlyApproved = String(req.query?.onlyApproved || '').toLowerCase().trim() === 'true';

        if (!approvalType || !approvalId) {
            return res.status(400).json({
                success: false,
                error: 'Missing required params: approvalType, approvalId'
            });
        }

        const tableMap = {
            'fp': { table: 'fp_approval_records', column: 'fp_codes' },
            'hpb': { table: 'hpb_approval_records', column: 'hpb_codes' },
            'lacing': { table: 'lacing_approval_records', column: 'lacing_codes' },
            'expansion': { table: 'expansion_approval_records', column: 'expansion_codes' },
            'brazer': { table: 'brazer_approval_records', column: 'brazer_codes' },
            'leak_testing': { table: 'leak_testing_approval_records', column: 'leak_testing_codes' },
            'packer': { table: 'packer_approval_records', column: 'packer_codes' }
        };

        const mapping = tableMap[String(approvalType).toLowerCase().trim()];
        if (!mapping) {
            return res.status(400).json({
                success: false,
                error: `Invalid approval type: ${approvalType}`
            });
        }

        const normalizedApprovalType = String(approvalType).toLowerCase().trim();
        const fetchQuery = `SELECT ${mapping.column} AS codes, order_id, unit_type FROM ${mapping.table} WHERE id = $1`;
        const fetchResult = await pool.query(fetchQuery, [approvalId]);

        if (fetchResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: `Approval record not found: ${approvalType} ID ${approvalId}`
            });
        }

        const row = fetchResult.rows[0];
        let codes = row.codes;
        if (typeof codes === 'string') {
            codes = JSON.parse(codes);
        }

        // Normalize legacy formats (string arrays) into { code, status }
        let visibleCodes = normalizeOperatorCodesArray(Array.isArray(codes) ? codes : []);

        // STRICT LC VIEW RULE:
        // LC View All must never show positions rejected in FP or HPB, even if LC has legacy codes for them.
        if (normalizedApprovalType === 'lacing') {
            const normalizedUnitType = normalizeUnitType(row.unit_type);
            const normalizedOrderId = String(row.order_id || '').trim();
            const rejectedPositions = new Set();

            const stageSources = [
                { table: 'fp_approval_records', column: 'fp_codes' },
                { table: 'hpb_approval_records', column: 'hpb_codes' }
            ];

            const extractRunningNumber = (codeStr, fallback) => {
                const parts = parseOperatorCodeParts(codeStr);
                if (parts && Number.isInteger(parts.runningNumber)) return parts.runningNumber;
                const raw = String(codeStr || '').trim();
                const pieces = raw.split('-').map(p => p.trim()).filter(Boolean);
                const last = parseInt(pieces[pieces.length - 1], 10);
                return Number.isInteger(last) ? last : fallback;
            };

            if (normalizedOrderId && normalizedUnitType) {
                for (const src of stageSources) {
                    try {
                        const q = `
                            SELECT ${src.column}
                            FROM ${src.table}
                            WHERE order_id = $1 AND unit_type = $2
                            ORDER BY created_at DESC
                            LIMIT 1
                        `;
                        const r = await pool.query(q, [normalizedOrderId, normalizedUnitType]);
                        if (!r.rows || r.rows.length === 0) continue;
                        let upstreamCodes = r.rows[0][src.column];
                        if (typeof upstreamCodes === 'string') {
                            try { upstreamCodes = JSON.parse(upstreamCodes); } catch { upstreamCodes = []; }
                        }
                        const arr = Array.isArray(upstreamCodes) ? upstreamCodes : [];
                        for (let i = 0; i < arr.length; i++) {
                            const item = arr[i];
                            const codeValue = (item && typeof item === 'object') ? item.code : item;
                            const statusValue = (item && typeof item === 'object') ? item.status : 'approved';
                            if (normalizeStatusValue(statusValue) !== 'rejected') continue;
                            const pos = extractRunningNumber(codeValue, i + 1);
                            if (Number.isInteger(pos)) rejectedPositions.add(pos);
                        }
                    } catch (err) {
                        if (err && err.code !== '42P01') {
                            console.warn('LC View filter failed to read upstream rejections:', err.message);
                        }
                    }
                }
            }

            visibleCodes = visibleCodes.filter((c, idx) => {
                const pos = extractRunningNumber(c?.code, idx + 1);
                return !rejectedPositions.has(pos);
            });
        }

        const returnedCodesRaw = onlyApproved ? filterApprovedCodes(visibleCodes) : visibleCodes;
        const returnedCodes = (Array.isArray(returnedCodesRaw) ? returnedCodesRaw : []).map(c => {
            const codeValue = (c && typeof c === 'object') ? (c.code || '') : String(c || '');
            return {
                ...(c && typeof c === 'object' ? c : { code: codeValue, status: 'approved' }),
                productUrl: buildProductUrl(req, codeValue)
            };
        });
        const approvedCount = filterApprovedCodes(visibleCodes).length;

        res.json({
            success: true,
            message: 'Approval codes fetched successfully',
            data: {
                approvalType,
                approvalId,
                codes: returnedCodes,
                approvedCount: onlyApproved ? returnedCodes.length : approvedCount
            }
        });
    } catch (error) {
        console.error('Error fetching approval codes:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch approval codes',
            details: error.message
        });
    }
});

app.post('/api/workflow/bulk-update-code-status', async (req, res) => {
    try {
        const { approvalType, approvalId, codeStatuses, actorOperatorType } = req.body;

        const normalizedApprovalType = String(approvalType || '').toLowerCase().trim();
        const normalizedActorRole = String(actorOperatorType || '').trim();

        console.log(`\n${'='.repeat(60)}`);
        console.log(`🔄 BULK UPDATE CODE STATUSES`);
        console.log(`${'='.repeat(60)}`);
        console.log(`   Approval Type: ${approvalType}`);
        console.log(`   Approval ID: ${approvalId}`);
        console.log(`   Actor Role: ${actorOperatorType}`);
        console.log(`   Updates Count: ${codeStatuses?.length || 0}`);

        if (!approvalType || !approvalId || !Array.isArray(codeStatuses)) {
            return res.status(400).json({
                success: false,
                error: 'Missing required fields: approvalType, approvalId, codeStatuses (array)'
            });
        }

        // SPECIAL RULE: HPB codes are editable ONLY by the HPB Operator.
        // Once HPB saves, the decision is FINAL and downstream sees approved-only.
        const isHpbBulkUpdate = (normalizedApprovalType === 'hpb');
        const isHpbSavingHpbCodes = (isHpbBulkUpdate && normalizedActorRole === 'HPB Operator');
        if (isHpbBulkUpdate && !normalizedActorRole) {
            return res.status(400).json({
                success: false,
                error: 'actorOperatorType is required when saving HPB code statuses'
            });
        }
        if (isHpbBulkUpdate && !isHpbSavingHpbCodes) {
            return res.status(403).json({
                success: false,
                error: 'Only HPB Operator may edit HPB code statuses'
            });
        }

        // Map approval type to table and column
        const tableMap = {
            'fp': { table: 'fp_approval_records', column: 'fp_codes' },
            'hpb': { table: 'hpb_approval_records', column: 'hpb_codes' },
            'lacing': { table: 'lacing_approval_records', column: 'lacing_codes' },
            'expansion': { table: 'expansion_approval_records', column: 'expansion_codes' },
            'brazer': { table: 'brazer_approval_records', column: 'brazer_codes' },
            'leak_testing': { table: 'leak_testing_approval_records', column: 'leak_testing_codes' },
            'packer': { table: 'packer_approval_records', column: 'packer_codes' }
        };

        const mapping = tableMap[approvalType];
        if (!mapping) {
            return res.status(400).json({
                success: false,
                error: `Invalid approval type: ${approvalType}`
            });
        }

        // Fetch current codes array + metadata for rejected-codes dashboard
        const fetchQuery = `
            SELECT ${mapping.column}, status, username, model_number, order_id, unit_type, operator_no
            FROM ${mapping.table}
            WHERE id = $1
        `;
        const fetchResult = await pool.query(fetchQuery, [approvalId]);

        if (fetchResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: `Approval record not found: ${approvalType} ID ${approvalId}`
            });
        }

        const metaRow = fetchResult.rows[0];
        const existingStageStatus = String(metaRow.status || '').toLowerCase().trim() || 'approved';
        let codes = metaRow[mapping.column];
        
        // Handle if codes is stored as string
        if (typeof codes === 'string') {
            codes = JSON.parse(codes);
        }

        // Apply all status updates (prefer matching by codeValue when provided)
        const timestamp = new Date().toISOString();
        let appliedCount = 0;
        const changedCodes = [];

        codeStatuses.forEach(({ index, status, codeValue }) => {
            const normalizedStatus = String(status || '').toLowerCase().trim();
            if (!['approved', 'rejected'].includes(normalizedStatus)) return;

            let codeIndex = -1;

            if (codeValue != null && String(codeValue).trim() !== '') {
                const wanted = String(codeValue).trim();
                codeIndex = codes.findIndex(c => {
                    const existing = (c && typeof c === 'object') ? c.code : c;
                    return String(existing || '').trim() === wanted;
                });
            }

            if (codeIndex < 0) {
                codeIndex = index;
            }

            if (codeIndex >= 0 && codeIndex < codes.length) {
                if (!codes[codeIndex] || typeof codes[codeIndex] !== 'object') {
                    codes[codeIndex] = { code: String(codes[codeIndex] || '') };
                }
                codes[codeIndex].status = normalizedStatus;
                codes[codeIndex].statusUpdatedAt = timestamp;
                appliedCount += 1;

                changedCodes.push({
                    code: codes[codeIndex].code,
                    status: normalizedStatus,
                    statusUpdatedAt: timestamp
                });
            }
        });

        // Stage-level status rules:
        // - FP/HPB: stage status is an operator decision; do NOT auto-flip from code statuses.
        // - From Lacing onward: after "Save Status", stage status MUST become rejected if ANY code is rejected.
        const deriveStageStatusFromCodesTypes = new Set(['lacing', 'expansion', 'leak_testing', 'brazer', 'packer']);
        const shouldDeriveStageStatus = deriveStageStatusFromCodesTypes.has(normalizedApprovalType);

        let derivedStageStatus = existingStageStatus;
        if (shouldDeriveStageStatus) {
            const normalizedCodesForStatus = normalizeOperatorCodesArray(Array.isArray(codes) ? codes : []);
            const rejectedCount = normalizedCodesForStatus.filter(c => normalizeStatusValue(c.status) === 'rejected').length;
            derivedStageStatus = rejectedCount > 0 ? 'rejected' : 'approved';
        }

        const updateQuery = shouldDeriveStageStatus
            ? `UPDATE ${mapping.table} SET ${mapping.column} = $1, status = $2 WHERE id = $3 RETURNING *`
            : `UPDATE ${mapping.table} SET ${mapping.column} = $1 WHERE id = $2 RETURNING *`;

        const updateParams = shouldDeriveStageStatus
            ? [JSON.stringify(codes), derivedStageStatus, approvalId]
            : [JSON.stringify(codes), approvalId];

        await pool.query(updateQuery, updateParams);

        // STAGE ISOLATION RULE: Each stage maintains its OWN permanent decisions.
        // Later stages (HPB, Lacing, etc.) CANNOT modify earlier stage (FP) decisions.
        // FP View All shows only FP stage statuses.
        // HPB View All shows only HPB stage statuses.
        // This ensures FP rejections remain REJECTED in FP View All forever.
        // (Previous code that overrode FP statuses from HPB decisions has been removed.)

        // Sync rejected codes index (best-effort; don't block operator flow)
        try {
            await syncRejectedOperatorCodesIndex({
                approvalType,
                approvalId,
                meta: metaRow,
                updates: changedCodes
            });
        } catch (syncErr) {
            console.error('Rejected codes index sync failed (bulk update):', syncErr);
        }

        console.log(`✅ Bulk status update completed: ${codeStatuses.length} codes updated`);

        res.json({
            success: true,
            message: 'Code statuses updated successfully',
            data: {
                approvalType,
                approvalId,
                updatedCount: appliedCount,
                stageStatus: shouldDeriveStageStatus ? derivedStageStatus : existingStageStatus,
                updatedCodes: codes
            }
        });

    } catch (error) {
        console.error('Error bulk updating code statuses:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to bulk update code statuses',
            details: error.message
        });
    }
});

// ========================================
// OPERATOR CODE CUMULATIVE ALLOCATION API
// ========================================

// Valid role keys for operator code generation
const OPERATOR_CODE_ROLE_KEYS = new Set([
    'fp', 'hpb', 'lacing', 'expansion', 'leak_testing', 'packer', 'brazer'
]);

function getPeriodPartsFromDate(dateInput) {
    const date = new Date(dateInput);
    if (isNaN(date.getTime())) {
        // Default to current month/year if parsing fails
        const now = new Date();
        return {
            month: String(now.getMonth() + 1).padStart(2, '0'),
            year: String(now.getFullYear())
        };
    }
    return {
        month: String(date.getMonth() + 1).padStart(2, '0'),
        year: String(date.getFullYear())
    };
}

function getPeriodKeyFromDate(dateInput) {
    const { month, year } = getPeriodPartsFromDate(dateInput);
    return `${month}-${year}`;
}

function getNumericOperatorIndex(operatorNo) {
    const raw = String(operatorNo || '').trim();
    const match = raw.match(/(\d+)/);
    return match ? match[1] : '';
}

function getOperatorCodePrefix(roleKey, operatorNo) {
    const key = String(roleKey || '').toLowerCase().trim();
    const operatorIndex = getNumericOperatorIndex(operatorNo);

    const baseMap = {
        fp: 'FP',
        hpb: 'HPB',
        lacing: 'LA',
        expansion: 'EXP',
        leak_testing: 'LT',
        packer: 'PK',
        brazer: 'BR'
    };
    const base = baseMap[key] || String(roleKey || '').toUpperCase();

    // Prefix rules (MANDATORY):
    // - Lacing => LA (no operator index)
    // - Brazer => BR (no operator index)
    // - Leak Testing => LT (no operator index)
    // - Packer => PK1 (operator index fixed to 1)
    if (key === 'packer') {
        return 'PK1';
    }
    if (key === 'lacing' || key === 'brazer' || key === 'leak_testing') {
        return base;
    }

    // Default behavior for other roles (keeps existing formats)
    return `${base}${operatorIndex}`;
}

function parseOperatorCodeParts(code) {
    const raw = String(code || '').trim();
    const parts = raw.split('-').map(p => p.trim()).filter(Boolean);
    if (parts.length < 4) return null;
    const runningNumber = parseInt(parts[parts.length - 1], 10);
    const year = parts[parts.length - 2];
    const month = parts[parts.length - 3];
    if (!month || !year || !Number.isInteger(runningNumber)) return null;
    return { month, year, runningNumber };
}

function normalizeStatusValue(status) {
    const s = String(status || 'approved').toLowerCase().trim();
    return s === 'rejected' ? 'rejected' : 'approved';
}

function normalizeUnitType(unitType) {
    const raw = String(unitType || '').toLowerCase().trim();
    if (!raw) return '';
    // Canonicalize common variants
    if (raw === 'heat exchanger' || raw === 'heat_exchanger' || raw === 'heatexchanger') return 'heat-exchanger';
    if (raw === 'condensing unit' || raw === 'condensing_unit' || raw === 'condensing') return 'condensing-unit';
    if (raw === 'evaporator unit' || raw === 'evaporator_unit' || raw === 'evaporator') return 'evaporator-unit';
    return raw;
}

/**
 * Allocate a cumulative range of operator codes for a given role.
 * Uses database transaction with row-level locking to ensure atomic allocation.
 * 
 * @param {string} roleKey - Role identifier (fp, hpb, lacing, expansion, leak_testing, packer, brazer)
 * @param {number} quantity - Number of codes to allocate
 * @returns {object} - { startNumber, endNumber, quantity, lastGeneratedNumber, rangeText }
 */
async function allocateOperatorCodeRange(roleKey, quantity) {
    if (!OPERATOR_CODE_ROLE_KEYS.has(roleKey)) {
        throw new Error(`Invalid roleKey: ${roleKey}. Must be one of: ${[...OPERATOR_CODE_ROLE_KEYS].join(', ')}`);
    }
    if (!Number.isInteger(quantity) || quantity < 1) {
        throw new Error(`Invalid quantity: ${quantity}. Must be a positive integer.`);
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Insert row if it doesn't exist (with default last_generated_number = 0)
        await client.query(`
            INSERT INTO operator_code_generation_state (role_key, last_generated_number)
            VALUES ($1, 0)
            ON CONFLICT (role_key) DO NOTHING
        `, [roleKey]);

        // Lock the row and get current value
        const result = await client.query(`
            SELECT last_generated_number FROM operator_code_generation_state
            WHERE role_key = $1
            FOR UPDATE
        `, [roleKey]);

        const lastGeneratedNumber = result.rows[0].last_generated_number;
        const startNumber = lastGeneratedNumber + 1;
        const endNumber = lastGeneratedNumber + quantity;

        // Update with new values
        await client.query(`
            UPDATE operator_code_generation_state
            SET last_generated_number = $1,
                start_number = $2,
                end_number = $3,
                quantity = $4,
                updated_at = CURRENT_TIMESTAMP
            WHERE role_key = $5
        `, [endNumber, startNumber, endNumber, quantity, roleKey]);

        await client.query('COMMIT');

        return {
            startNumber,
            endNumber,
            quantity,
            lastGeneratedNumber: endNumber,
            rangeText: `${startNumber} to ${endNumber}`
        };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function allocateOperatorCodeRangeV2(roleKey, operatorNo, periodKey, quantity, unitType) {
    if (!OPERATOR_CODE_ROLE_KEYS.has(roleKey)) {
        throw new Error(`Invalid roleKey: ${roleKey}. Must be one of: ${[...OPERATOR_CODE_ROLE_KEYS].join(', ')}`);
    }
    if (!operatorNo || !String(operatorNo).trim()) {
        throw new Error('operatorNo is required');
    }
    if (!periodKey || !String(periodKey).trim()) {
        throw new Error('periodKey is required');
    }
    if (!Number.isInteger(quantity) || quantity < 1) {
        throw new Error(`Invalid quantity: ${quantity}. Must be a positive integer.`);
    }

    const normalizedUnitType = normalizeUnitType(unitType);
    const useV3 = Boolean(normalizedUnitType);
    const stateTable = useV3 ? 'operator_code_generation_state_v3' : 'operator_code_generation_state_v2';

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        if (useV3) {
            await client.query(`
                INSERT INTO ${stateTable} (unit_type, role_key, operator_no, period_key, last_generated_number)
                VALUES ($1, $2, $3, $4, 0)
                ON CONFLICT (unit_type, role_key, operator_no, period_key) DO NOTHING
            `, [normalizedUnitType, roleKey, operatorNo, periodKey]);

            const result = await client.query(`
                SELECT last_generated_number
                FROM ${stateTable}
                WHERE unit_type = $1 AND role_key = $2 AND operator_no = $3 AND period_key = $4
                FOR UPDATE
            `, [normalizedUnitType, roleKey, operatorNo, periodKey]);

            const lastGeneratedNumber = result.rows[0].last_generated_number;
            const startNumber = lastGeneratedNumber + 1;
            const endNumber = lastGeneratedNumber + quantity;

            await client.query(`
                UPDATE ${stateTable}
                SET last_generated_number = $1,
                    updated_at = CURRENT_TIMESTAMP
                WHERE unit_type = $2 AND role_key = $3 AND operator_no = $4 AND period_key = $5
            `, [endNumber, normalizedUnitType, roleKey, operatorNo, periodKey]);

            await client.query('COMMIT');

            return {
                unitType: normalizedUnitType,
                roleKey,
                operatorNo,
                periodKey,
                startNumber,
                endNumber,
                quantity,
                lastGeneratedNumber: endNumber,
                rangeText: `${startNumber} to ${endNumber}`
            };
        }

        await client.query(`
            INSERT INTO ${stateTable} (role_key, operator_no, period_key, last_generated_number)
            VALUES ($1, $2, $3, 0)
            ON CONFLICT (role_key, operator_no, period_key) DO NOTHING
        `, [roleKey, operatorNo, periodKey]);

        const result = await client.query(`
            SELECT last_generated_number
            FROM ${stateTable}
            WHERE role_key = $1 AND operator_no = $2 AND period_key = $3
            FOR UPDATE
        `, [roleKey, operatorNo, periodKey]);

        const lastGeneratedNumber = result.rows[0].last_generated_number;
        const startNumber = lastGeneratedNumber + 1;
        const endNumber = lastGeneratedNumber + quantity;

        await client.query(`
            UPDATE ${stateTable}
            SET last_generated_number = $1,
                updated_at = CURRENT_TIMESTAMP
            WHERE role_key = $2 AND operator_no = $3 AND period_key = $4
        `, [endNumber, roleKey, operatorNo, periodKey]);

        await client.query('COMMIT');

        return {
            roleKey,
            operatorNo,
            periodKey,
            startNumber,
            endNumber,
            quantity,
            lastGeneratedNumber: endNumber,
            rangeText: `${startNumber} to ${endNumber}`
        };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

// API endpoint: Allocate operator code range
app.post('/api/operator-codes/allocate', async (req, res) => {
    try {
        const { roleKey, quantity, operatorNo, dateManufacture, unitType } = req.body;

        if (!roleKey || quantity === undefined || !operatorNo || !dateManufacture) {
            return res.status(400).json({
                success: false,
                error: 'Missing required fields: roleKey, quantity, operatorNo, dateManufacture'
            });
        }

        const normalizedRoleKey = String(roleKey).toLowerCase().trim();
        const periodKey = getPeriodKeyFromDate(dateManufacture);
        const allocation = await allocateOperatorCodeRangeV2(normalizedRoleKey, String(operatorNo).trim(), periodKey, parseInt(quantity), unitType);

        res.json({
            success: true,
            data: allocation
        });
    } catch (error) {
        console.error('Error allocating operator code range:', error.message);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Backend-generated operator codes (NO padding; starts from 1; monthly reset enforced by v2 table)
app.post('/api/operator-codes/generate', async (req, res) => {
    try {
        const { roleKey, operatorNo, dateManufacture, quantity, sourceCodes, unitType, orderId } = req.body;
        const normalizedRoleKey = String(roleKey || '').toLowerCase().trim();

        if (!OPERATOR_CODE_ROLE_KEYS.has(normalizedRoleKey)) {
            return res.status(400).json({ success: false, error: `Invalid roleKey: ${roleKey}` });
        }
        if (!operatorNo || !String(operatorNo).trim()) {
            return res.status(400).json({ success: false, error: 'operatorNo is required' });
        }

        const prefix = getOperatorCodePrefix(normalizedRoleKey, operatorNo);

        // STRICT BUSINESS RULE (LC / Lacing):
        // If a unit was REJECTED in FP stage OR HPB stage, it must NOT appear in Lacing stage at all.
        const normalizedUnitType = normalizeUnitType(unitType);
        const normalizedOrderId = String(orderId || '').trim();

        async function collectRejectedPositionsFromFpAndHpb() {
            const rejectedPositions = new Set();
            if (!normalizedOrderId || !normalizedUnitType) return rejectedPositions;

            const stageSources = [
                { table: 'fp_approval_records', column: 'fp_codes' },
                { table: 'hpb_approval_records', column: 'hpb_codes' }
            ];

            const extractRunningNumber = (codeStr, fallback) => {
                const parts = parseOperatorCodeParts(codeStr);
                if (parts && Number.isInteger(parts.runningNumber)) return parts.runningNumber;
                const raw = String(codeStr || '').trim();
                const pieces = raw.split('-').map(p => p.trim()).filter(Boolean);
                const last = parseInt(pieces[pieces.length - 1], 10);
                return Number.isInteger(last) ? last : fallback;
            };

            for (const src of stageSources) {
                try {
                    const q = `
                        SELECT ${src.column}
                        FROM ${src.table}
                        WHERE order_id = $1 AND unit_type = $2
                        ORDER BY created_at DESC
                        LIMIT 1
                    `;
                    const r = await pool.query(q, [normalizedOrderId, normalizedUnitType]);
                    if (!r.rows || r.rows.length === 0) continue;

                    let codes = r.rows[0][src.column];
                    if (typeof codes === 'string') {
                        try { codes = JSON.parse(codes); } catch { codes = []; }
                    }

                    const arr = Array.isArray(codes) ? codes : [];
                    for (let i = 0; i < arr.length; i++) {
                        const item = arr[i];
                        const codeValue = (item && typeof item === 'object') ? item.code : item;
                        const statusValue = (item && typeof item === 'object') ? item.status : 'approved';
                        if (normalizeStatusValue(statusValue) !== 'rejected') continue;
                        const pos = extractRunningNumber(codeValue, i + 1);
                        if (Number.isInteger(pos)) rejectedPositions.add(pos);
                    }
                } catch (err) {
                    if (err && err.code !== '42P01') {
                        console.warn('Failed to read upstream rejection codes:', err.message);
                    }
                }
            }

            return rejectedPositions;
        }

        // FP is the only stage that allocates NEW running numbers.
        if (normalizedRoleKey === 'fp') {
            if (!dateManufacture) {
                return res.status(400).json({ success: false, error: 'dateManufacture is required for FP generation' });
            }
            const qty = parseInt(quantity);
            if (!Number.isInteger(qty) || qty < 1) {
                return res.status(400).json({ success: false, error: 'quantity must be a positive integer' });
            }

            const { month, year } = getPeriodPartsFromDate(dateManufacture);
            const periodKey = `${month}-${year}`;
            const allocation = await allocateOperatorCodeRangeV2(normalizedRoleKey, String(operatorNo).trim(), periodKey, qty, unitType);

            const nowIso = new Date().toISOString();
            const codes = [];
            for (let seq = allocation.startNumber; seq <= allocation.endNumber; seq++) {
                const codeValue = `${prefix}-${month}-${year}-${seq}`;
                codes.push({
                    code: codeValue,
                    status: 'approved',
                    statusUpdatedAt: nowIso,
                    productUrl: buildProductUrl(req, codeValue)
                });
            }

            return res.json({
                success: true,
                data: {
                    roleKey: normalizedRoleKey,
                    operatorNo: String(operatorNo).trim(),
                    prefix,
                    periodKey,
                    unitType: normalizeUnitType(unitType),
                    allocation,
                    codes
                }
            });
        }

        // SPECIAL RULE: HPB generates codes for ALL FP codes (approved + rejected)
        // and inherits status by sequence index. Other downstream operators get approved-only.
        if (!Array.isArray(sourceCodes)) {
            return res.status(400).json({ success: false, error: 'sourceCodes array is required for downstream generation' });
        }

        const nowIso = new Date().toISOString();
        const codes = [];

        // HPB SPECIAL RULE: Generate for ALL FP codes, inherit status by sequence index
        if (normalizedRoleKey === 'hpb') {
            const allUpstream = sourceCodes
                .filter(Boolean)
                .map(c => {
                    if (typeof c === 'string') return { code: c, status: 'approved' };
                    return { code: c.code, status: normalizeStatusValue(c.status) };
                });

            for (const upstream of allUpstream) {
                const parts = parseOperatorCodeParts(upstream.code);
                if (!parts) continue;

                const month = String(parts.month).padStart(2, '0');
                const year = String(parts.year);
                const runningNumber = parts.runningNumber;

                // Inherit status from FP code (approved or rejected)
                codes.push({
                    code: `${prefix}-${month}-${year}-${runningNumber}`,
                    status: normalizeStatusValue(upstream.status), // INHERIT status from FP
                    statusUpdatedAt: nowIso,
                    sourceCode: String(upstream.code || '').trim(),
                    productUrl: buildProductUrl(req, `${prefix}-${month}-${year}-${runningNumber}`)
                });
            }
        } else {
            // Other downstream operators: ONLY approved codes
            // APPROVAL-ONLY FORWARD FLOW: Rejected codes are skipped entirely
            let approvedUpstream = sourceCodes
                .filter(Boolean)
                .map(c => {
                    if (typeof c === 'string') return { code: c, status: 'approved' };
                    return { code: c.code, status: normalizeStatusValue(c.status) };
                })
                .filter(c => normalizeStatusValue(c.status) === 'approved');

            // LC RULE: Filter out positions rejected in FP or HPB, even if HPB approved them.
            if (normalizedRoleKey === 'lacing') {
                if (!normalizedOrderId || !normalizedUnitType) {
                    return res.status(400).json({
                        success: false,
                        error: 'orderId and unitType are required for lacing generation'
                    });
                }
                const rejectedPositions = await collectRejectedPositionsFromFpAndHpb();
                approvedUpstream = approvedUpstream.filter((upstream, idx) => {
                    const parts = parseOperatorCodeParts(upstream.code);
                    const runningNumber = parts && Number.isInteger(parts.runningNumber) ? parts.runningNumber : (idx + 1);
                    return !rejectedPositions.has(runningNumber);
                });
            }

            for (const upstream of approvedUpstream) {
                const parts = parseOperatorCodeParts(upstream.code);
                if (!parts) continue;

                const month = String(parts.month).padStart(2, '0');
                const year = String(parts.year);
                const runningNumber = parts.runningNumber;

                codes.push({
                    code: `${prefix}-${month}-${year}-${runningNumber}`,
                    status: 'approved',
                    statusUpdatedAt: nowIso,
                    sourceCode: String(upstream.code || '').trim(),
                    productUrl: buildProductUrl(req, `${prefix}-${month}-${year}-${runningNumber}`)
                });
            }
        }

        return res.json({
            success: true,
            data: {
                roleKey: normalizedRoleKey,
                operatorNo: String(operatorNo).trim(),
                prefix,
                unitType: normalizeUnitType(unitType),
                codes
            }
        });
    } catch (error) {
        console.error('Error generating operator codes:', error);
        res.status(500).json({ success: false, error: 'Failed to generate operator codes', details: error.message });
    }
});

// API endpoint: Get current state for a role (read-only)
app.get('/api/operator-codes/state/:roleKey', async (req, res) => {
    try {
        const { roleKey } = req.params;

        const operatorNo = String(req.query?.operatorNo || '').trim();
        const periodKey = String(req.query?.periodKey || '').trim();
        const unitType = String(req.query?.unitType || '').trim();

        // Prefer v3 when unitType is provided; else fall back to v2.
        if (operatorNo && periodKey) {
            const normalizedUnitType = normalizeUnitType(unitType);
            if (normalizedUnitType) {
                const resultV3 = await safeQuery(`
                    SELECT unit_type, role_key, operator_no, period_key, last_generated_number, updated_at
                    FROM operator_code_generation_state_v3
                    WHERE unit_type = $1 AND role_key = $2 AND operator_no = $3 AND period_key = $4
                `, [normalizedUnitType, String(roleKey).toLowerCase().trim(), operatorNo, periodKey]);

                if (resultV3.rows.length === 0) {
                    return res.json({
                        success: true,
                        data: {
                            unitType: normalizedUnitType,
                            roleKey: String(roleKey).toLowerCase().trim(),
                            operatorNo,
                            periodKey,
                            last_generated_number: 0
                        }
                    });
                }

                return res.json({ success: true, data: resultV3.rows[0] });
            }

            const resultV2 = await safeQuery(`
                SELECT role_key, operator_no, period_key, last_generated_number, updated_at
                FROM operator_code_generation_state_v2
                WHERE role_key = $1 AND operator_no = $2 AND period_key = $3
            `, [String(roleKey).toLowerCase().trim(), operatorNo, periodKey]);

            if (resultV2.rows.length === 0) {
                return res.json({
                    success: true,
                    data: {
                        role_key: roleKey,
                        operator_no: operatorNo,
                        period_key: periodKey,
                        last_generated_number: 0
                    }
                });
            }

            return res.json({ success: true, data: resultV2.rows[0] });
        }

        // Legacy state
        const result = await safeQuery(`
            SELECT role_key, last_generated_number, start_number, end_number, quantity, updated_at
            FROM operator_code_generation_state
            WHERE role_key = $1
        `, [roleKey]);

        if (result.rows.length === 0) {
            return res.json({
                success: true,
                data: {
                    role_key: roleKey,
                    last_generated_number: 0,
                    start_number: null,
                    end_number: null,
                    quantity: null
                }
            });
        }

        res.json({
            success: true,
            data: result.rows[0]
        });
    } catch (error) {
        console.error('Error fetching operator code state:', error.message);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ========================================
// SERIAL NUMBER LOOKUP API - For Barcode Scanning
// ========================================

// API to fetch details when a barcode (serial number) is scanned
// Returns: Model Number, Order ID, Date of Manufacturing, Last Status
app.get('/api/serial/lookup/:serialNumber', async (req, res) => {
    try {
        const { serialNumber } = req.params;
        
        if (!serialNumber || !serialNumber.trim()) {
            return res.status(400).json({
                success: false,
                error: 'Serial number is required'
            });
        }

        const trimmedSerial = serialNumber.trim().toUpperCase();
        console.log(`🔍 Serial number lookup: ${trimmedSerial}`);

        // Parse serial to get prefix and sequence number
        // Format: H0126-00054 (prefix-sequence)
        const serialMatch = trimmedSerial.match(/^([A-Z]\d{4})-(\d{5})$/);
        if (!serialMatch) {
            return res.status(400).json({
                success: false,
                error: 'Invalid serial number format. Expected format: X0126-00054'
            });
        }

        const [, prefix, sequenceStr] = serialMatch;
        const sequence = parseInt(sequenceStr, 10);

        // Search across all unit entry tables
        // A serial falls within a range if: start_sequence <= serial_sequence <= end_sequence
        const tables = [
            { table: 'heat_exchanger_entries', unitType: 'Heat Exchanger' },
            { table: 'condensing_unit_entries', unitType: 'Condensing Unit' },
            { table: 'evaporator_unit_entries', unitType: 'Evaporator Unit' }
        ];

        for (const { table, unitType } of tables) {
            try {
                // Query to find entry where serial falls within range
                const query = `
                    SELECT 
                        id,
                        model_number,
                        order_id,
                        date_manufacture,
                        serial_number as start_serial,
                        serial_end_number as end_serial,
                        serial_range,
                        quantity,
                        status,
                        created_at
                    FROM ${table}
                    WHERE serial_number IS NOT NULL
                      AND serial_number != ''
                      AND serial_number LIKE $1
                      AND (
                          -- Single serial (no end number) - exact match
                          (serial_end_number IS NULL AND CAST(SUBSTRING(serial_number FROM POSITION('-' IN serial_number) + 1) AS INTEGER) = $2)
                          OR
                          -- Range - serial falls within start and end
                          (serial_end_number IS NOT NULL 
                           AND CAST(SUBSTRING(serial_number FROM POSITION('-' IN serial_number) + 1) AS INTEGER) <= $2
                           AND CAST(SUBSTRING(serial_end_number FROM POSITION('-' IN serial_end_number) + 1) AS INTEGER) >= $2)
                      )
                    ORDER BY created_at DESC
                    LIMIT 1
                `;

                const result = await safeQuery(query, [`${prefix}-%`, sequence]);

                if (result.rows.length > 0) {
                    const record = result.rows[0];
                    console.log(`✅ Found serial ${trimmedSerial} in ${unitType}`);
                    
                    return res.json({
                        success: true,
                        found: true,
                        data: {
                            serialNumber: trimmedSerial,
                            modelNumber: record.model_number || '-',
                            orderId: record.order_id || '-',
                            manufacturingDate: record.date_manufacture || '-',
                            dateOfManufacturing: record.date_manufacture || '-',
                            status: record.status || 'APPROVED',
                            lastStatus: record.status || 'APPROVED',
                            unitType: unitType,
                            serialRange: record.serial_range || `${record.start_serial} to ${record.end_serial}`,
                            quantity: record.quantity || 1
                        }
                    });
                }
            } catch (tableError) {
                console.log(`Table ${table} error: ${tableError.message}`);
            }
        }

        // Serial not found in any table
        return res.json({
            success: true,
            found: false,
            message: `Serial number "${trimmedSerial}" not found in any records`
        });

    } catch (error) {
        console.error('Error in serial number lookup:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup serial number',
            details: error.message
        });
    }
});

// POST version for serial lookup (for compatibility with scanner devices)
app.post('/api/serial/lookup', async (req, res) => {
    try {
        const { serialNumber, serial, code } = req.body;
        const serialToLookup = serialNumber || serial || code;
        
        if (!serialToLookup || !serialToLookup.trim()) {
            return res.status(400).json({
                success: false,
                error: 'Serial number is required (serialNumber, serial, or code field)'
            });
        }

        // Redirect to GET handler by making internal call
        const trimmedSerial = serialToLookup.trim().toUpperCase();
        
        // Reuse the GET endpoint logic
        const response = await fetch(`http://localhost:${PORT}/api/serial/lookup/${encodeURIComponent(trimmedSerial)}`);
        const data = await response.json();
        res.json(data);
        
    } catch (error) {
        console.error('Error in serial number lookup (POST):', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup serial number',
            details: error.message
        });
    }
});

// ========================================
// BARCODE SCAN API - Lookup by Operator Code
// ========================================

// API to fetch details when a barcode (operator code) is scanned
// Returns: Model Number, Order ID, Date of Manufacturing, Last Status, Operator Code
app.get('/api/barcode/scan/:operatorCode', async (req, res) => {
    try {
        const { operatorCode } = req.params;
        
        if (!operatorCode || !operatorCode.trim()) {
            return res.status(400).json({
                success: false,
                error: 'Operator code is required'
            });
        }

        const trimmedCode = extractCodeFromScanInput(operatorCode);
        console.log(`🔍 Barcode scan lookup: ${trimmedCode}`);

        // Search in packer_approval_records first (final stage)
        // Packer codes are stored as JSONB array with format: [{code: "PK1-01-2026-2", status: "approved"}]
        const packerQuery = `
            SELECT 
                p.id,
                p.model_number,
                p.order_id,
                p.date_manufacture,
                p.status as approval_status,
                p.unit_type,
                p.operator_no,
                p.packing_type,
                p.approved_at,
                elem->>'code' as operator_code,
                elem->>'status' as code_status
            FROM packer_approval_records p
            CROSS JOIN LATERAL jsonb_array_elements(p.packer_codes) AS elem
            WHERE LOWER(TRIM(elem->>'code')) = LOWER($1)
            ORDER BY p.created_at DESC
            LIMIT 1
        `;

        const packerResult = await safeQuery(packerQuery, [trimmedCode]);

        if (packerResult.rows.length > 0) {
            const record = packerResult.rows[0];

            // Best-effort: cache into serial_scan_records
            try {
                await upsertSerialScanRecord({
                    operatorCode: record.operator_code,
                    modelNumber: record.model_number,
                    manufacturingDate: record.date_manufacture,
                    orderId: record.order_id,
                    unitType: record.unit_type,
                    certifiedBy: record.username || record.operator_no || 'Packer',
                    certificationStatus: record.code_status || record.approval_status || 'approved',
                    approvedAt: record.approved_at
                });
            } catch (e) {
                // ignore
            }

            return res.json({
                success: true,
                found: true,
                data: {
                    operatorCode: record.operator_code,
                    modelNumber: record.model_number || '-',
                    orderId: record.order_id || '-',
                    dateOfManufacturing: record.date_manufacture || '-',
                    manufacturingDate: record.date_manufacture || '-',
                    lastStatus: record.code_status || record.approval_status || 'APPROVED',
                    status: record.code_status || record.approval_status || 'APPROVED',
                    operatorType: 'Packer',
                    unitType: record.unit_type || '-',
                    packingType: record.packing_type || '-',
                    approvedAt: record.approved_at || '-'
                }
            });
        }

        // If not found in Packer records, check other approval tables
        // This provides backward compatibility if codes from other stages are scanned

        const approvalTables = [
            { table: 'leak_testing_approval_records', column: 'leak_testing_codes', operatorType: 'Leak Testing' },
            { table: 'brazer_approval_records', column: 'brazer_codes', operatorType: 'Brazer' },
            { table: 'expansion_approval_records', column: 'expansion_codes', operatorType: 'Expansion' },
            { table: 'lacing_approval_records', column: 'lacing_codes', operatorType: 'Lacing' },
            { table: 'hpb_approval_records', column: 'hpb_codes', operatorType: 'HPB' },
            { table: 'fp_approval_records', column: 'fp_codes', operatorType: 'FP' }
        ];

        for (const { table, column, operatorType } of approvalTables) {
            try {
                const query = `
                    SELECT 
                        r.id,
                        r.model_number,
                        r.order_id,
                        r.date_manufacture,
                        r.status as approval_status,
                        r.unit_type,
                        r.operator_no,
                        r.approved_at,
                        elem->>'code' as operator_code,
                        elem->>'status' as code_status
                    FROM ${table} r
                    CROSS JOIN LATERAL jsonb_array_elements(r.${column}) AS elem
                    WHERE LOWER(TRIM(elem->>'code')) = LOWER($1)
                    ORDER BY r.created_at DESC
                    LIMIT 1
                `;

                const result = await safeQuery(query, [trimmedCode]);

                if (result.rows.length > 0) {
                    const record = result.rows[0];
                    return res.json({
                        success: true,
                        found: true,
                        data: {
                            operatorCode: record.operator_code,
                            modelNumber: record.model_number || '-',
                            orderId: record.order_id || '-',
                            dateOfManufacturing: record.date_manufacture || '-',
                            manufacturingDate: record.date_manufacture || '-',
                            lastStatus: record.code_status || record.approval_status || 'APPROVED',
                            status: record.code_status || record.approval_status || 'APPROVED',
                            operatorType: operatorType,
                            unitType: record.unit_type || '-',
                            approvedAt: record.approved_at || '-'
                        }
                    });
                }
            } catch (tableError) {
                // Table might not exist, continue to next
                console.log(`Table ${table} not found or error: ${tableError.message}`);
            }
        }

        // Code not found in any table
        return res.json({
            success: true,
            found: false,
            message: `Operator code "${trimmedCode}" not found in any approval records`
        });

    } catch (error) {
        console.error('Error in barcode scan lookup:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup barcode',
            details: error.message
        });
    }
});

// POST version for scanning barcodes (for compatibility with scanner devices that POST data)
app.post('/api/barcode/scan', async (req, res) => {
    try {
        const { operatorCode, code, barcode } = req.body;
        const codeToLookup = operatorCode || code || barcode;
        
        if (!codeToLookup || !codeToLookup.trim()) {
            return res.status(400).json({
                success: false,
                error: 'Operator code is required (operatorCode, code, or barcode field)'
            });
        }

        // Redirect to GET handler logic
        const trimmedCode = extractCodeFromScanInput(codeToLookup);
        console.log(`🔍 Barcode scan lookup (POST): ${trimmedCode}`);

        // Search in packer_approval_records first (final stage)
        const packerQuery = `
            SELECT 
                p.id,
                p.model_number,
                p.order_id,
                p.date_manufacture,
                p.status as approval_status,
                p.unit_type,
                p.operator_no,
                p.packing_type,
                p.approved_at,
                elem->>'code' as operator_code,
                elem->>'status' as code_status
            FROM packer_approval_records p
            CROSS JOIN LATERAL jsonb_array_elements(p.packer_codes) AS elem
            WHERE LOWER(TRIM(elem->>'code')) = LOWER($1)
            ORDER BY p.created_at DESC
            LIMIT 1
        `;

        const packerResult = await safeQuery(packerQuery, [trimmedCode]);

        if (packerResult.rows.length > 0) {
            const record = packerResult.rows[0];

            // Best-effort: cache into serial_scan_records
            try {
                await upsertSerialScanRecord({
                    operatorCode: record.operator_code,
                    modelNumber: record.model_number,
                    manufacturingDate: record.date_manufacture,
                    orderId: record.order_id,
                    unitType: record.unit_type,
                    certifiedBy: record.username || record.operator_no || 'Packer',
                    certificationStatus: record.code_status || record.approval_status || 'approved',
                    approvedAt: record.approved_at
                });
            } catch (e) {
                // ignore
            }

            return res.json({
                success: true,
                found: true,
                data: {
                    operatorCode: record.operator_code,
                    modelNumber: record.model_number || '-',
                    orderId: record.order_id || '-',
                    dateOfManufacturing: record.date_manufacture || '-',
                    manufacturingDate: record.date_manufacture || '-',
                    lastStatus: record.code_status || record.approval_status || 'APPROVED',
                    status: record.code_status || record.approval_status || 'APPROVED',
                    operatorType: 'Packer',
                    unitType: record.unit_type || '-',
                    packingType: record.packing_type || '-',
                    approvedAt: record.approved_at || '-'
                }
            });
        }

        // If not found in Packer records, check other approval tables
        const approvalTables = [
            { table: 'leak_testing_approval_records', column: 'leak_testing_codes', operatorType: 'Leak Testing' },
            { table: 'brazer_approval_records', column: 'brazer_codes', operatorType: 'Brazer' },
            { table: 'expansion_approval_records', column: 'expansion_codes', operatorType: 'Expansion' },
            { table: 'lacing_approval_records', column: 'lacing_codes', operatorType: 'Lacing' },
            { table: 'hpb_approval_records', column: 'hpb_codes', operatorType: 'HPB' },
            { table: 'fp_approval_records', column: 'fp_codes', operatorType: 'FP' }
        ];

        for (const { table, column, operatorType } of approvalTables) {
            try {
                const query = `
                    SELECT 
                        r.id,
                        r.model_number,
                        r.order_id,
                        r.date_manufacture,
                        r.status as approval_status,
                        r.unit_type,
                        r.operator_no,
                        r.approved_at,
                        elem->>'code' as operator_code,
                        elem->>'status' as code_status
                    FROM ${table} r
                    CROSS JOIN LATERAL jsonb_array_elements(r.${column}) AS elem
                    WHERE LOWER(TRIM(elem->>'code')) = LOWER($1)
                    ORDER BY r.created_at DESC
                    LIMIT 1
                `;

                const result = await safeQuery(query, [trimmedCode]);

                if (result.rows.length > 0) {
                    const record = result.rows[0];
                    return res.json({
                        success: true,
                        found: true,
                        data: {
                            operatorCode: record.operator_code,
                            modelNumber: record.model_number || '-',
                            orderId: record.order_id || '-',
                            dateOfManufacturing: record.date_manufacture || '-',
                            manufacturingDate: record.date_manufacture || '-',
                            lastStatus: record.code_status || record.approval_status || 'APPROVED',
                            status: record.code_status || record.approval_status || 'APPROVED',
                            operatorType: operatorType,
                            unitType: record.unit_type || '-',
                            approvedAt: record.approved_at || '-'
                        }
                    });
                }
            } catch (tableError) {
                console.log(`Table ${table} not found or error: ${tableError.message}`);
            }
        }

        // Code not found in any table
        return res.json({
            success: true,
            found: false,
            message: `Operator code "${trimmedCode}" not found in any approval records`
        });

    } catch (error) {
        console.error('Error in barcode scan lookup (POST):', error);
        res.status(500).json({
            success: false,
            error: 'Failed to lookup barcode',
            details: error.message
        });
    }
});

// ========================================
// PRODUCT DETAILS PAGE (for barcode scanners)
// ========================================

app.get('/product/:serialNumber', async (req, res) => {
    try {
        const rawParam = req.params.serialNumber;
        const code = extractCodeFromScanInput(rawParam);
        if (!code) {
            return res.status(400).send('Invalid product code');
        }

        await ensureSerialScanRecordsTable();

        // 1) Fast path: serial_scan_records table
        let row = null;
        try {
            const r = await safeQuery(
                `SELECT * FROM serial_scan_records WHERE LOWER(operator_code) = LOWER($1) OR LOWER(serial_number) = LOWER($1) ORDER BY updated_at DESC NULLS LAST, created_at DESC LIMIT 1`,
                [code]
            );
            row = r?.rows?.[0] || null;
        } catch (e) {
            // ignore and fall back
        }

        if (!row) {
            // 2) Fallback: derive from approval records (packer preferred)
            const details = await lookupOperatorCodeDetailsFromApprovals(code);
            if (details) {
                // Best-effort cache for next time
                try {
                    await upsertSerialScanRecord({
                        operatorCode: details.operatorCode,
                        modelNumber: details.modelNumber,
                        manufacturingDate: details.manufacturingDate,
                        orderId: details.orderId,
                        unitType: details.unitType,
                        certifiedBy: details.certifiedBy,
                        certificationStatus: details.certificationStatus,
                        approvedAt: details.approvedAt
                    });
                } catch {
                    // ignore
                }

                return res.status(200).send(renderProductDetailsPage({
                    operatorCode: details.operatorCode,
                    modelNumber: details.modelNumber,
                    manufacturingDate: details.manufacturingDate,
                    orderId: details.orderId,
                    certifiedBy: details.certifiedBy,
                    certificationStatus: details.certificationStatus,
                    unitType: details.unitType,
                    approvedAt: details.approvedAt
                }));
            }

            return res.status(404).send(renderProductDetailsPage({
                operatorCode: code,
                modelNumber: null,
                manufacturingDate: null,
                orderId: null,
                certifiedBy: null,
                certificationStatus: 'rejected',
                unitType: null,
                approvedAt: null
            }));
        }

        return res.status(200).send(renderProductDetailsPage({
            operatorCode: row.operator_code,
            modelNumber: row.model_number,
            manufacturingDate: row.manufacturing_date,
            orderId: row.order_id,
            certifiedBy: row.certified_by,
            certificationStatus: row.certification_status,
            unitType: row.unit_type,
            approvedAt: row.approved_at
        }));
    } catch (error) {
        console.error('Error serving product details page:', error);
        return res.status(500).send('Failed to load product details');
    }
});

// Root route - serve smart router that checks user type and redirects accordingly
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index-router.html'));
});

// Catch-all route for SPA - serve proper HTML files for specific routes
app.get('*', (req, res) => {
    if (!req.path.startsWith('/api')) {
        // Route to specific HTML files instead of always serving index.html
        const filePath = path.join(__dirname, req.path);
        
        // Check if the requested file exists
        if (require('fs').existsSync(filePath)) {
            res.sendFile(filePath);
        } else {
            // If file doesn't exist, serve smart router as default
            res.sendFile(path.join(__dirname, 'index-router.html'));
        }
    } else {
        res.status(404).json({ error: 'API endpoint not found' });
    }
});

// Start server
app.listen(PORT, () => {
    console.log('==========================================');
    console.log('🚀 Pragya Refrigeration Server Started');
    console.log('==========================================');
    console.log(`📡 Server running on: http://localhost:${PORT}`);
    console.log(`🌐 Open application: http://localhost:${PORT}`);
    console.log(`💾 Database: PostgreSQL (Neon)`);
    console.log('==========================================');
    
    // Start periodic health check
    startHealthCheck();
    console.log('✅ Database health check started (runs every 5 minutes)');
});

// Graceful shutdown
process.on('SIGTERM', () => {
    console.log('⏹️  SIGTERM signal received: closing HTTP server');
    pool.end(() => {
        console.log('💾 Database connection pool closed');
    });
});

process.on('SIGINT', () => {
    console.log('\n⏹️  SIGINT signal received: closing HTTP server');
    pool.end(() => {
        console.log('💾 Database connection pool closed');
        process.exit(0);
    });
});
