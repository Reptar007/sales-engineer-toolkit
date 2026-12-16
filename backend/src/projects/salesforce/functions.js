import * as dotenv from 'dotenv';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import jsforce from 'jsforce';
import { execSync } from 'child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SNAPSHOTS_DIR = resolve(__dirname, '../../../data/snapshots');
const REGISTRY_PATH = resolve(SNAPSHOTS_DIR, 'registry.json');

dotenv.config();

/**
 * Resolve a value from 1Password if it's an op:// reference, otherwise return as-is.
 * Exported for use in config so report IDs sent to the frontend are never op:// references.
 * @param {string} value - The value to resolve (may be op:// reference or plain value)
 * @returns {string} The resolved value
 */
export function resolve1PasswordValue(value) {
  if (!value) return value;

  // Check if it's a 1Password reference
  if (value.startsWith('op://')) {
    try {
      // For field references like op://vault/item/field, use op read
      return execSync(`op read "${value}"`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'], // Capture stderr to prevent it from being displayed
      }).trim();
    } catch (error) {
      // If op read fails, try op item get as fallback
      try {
        // Extract vault, item, and field from the op:// path
        // Format: op://vault/item/field
        const pathParts = value.replace('op://', '').split('/');
        const vault = pathParts[0];
        const item = pathParts[1]; // Item name is the second part
        const fieldName = pathParts[2]; // Field name is the third part

        // Try to get the item and extract the field value
        const result = execSync(`op item get "${item}" --vault "${vault}" --format json`, {
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'pipe'], // Capture stderr
        });
        const itemData = JSON.parse(result);

        // Find the field by label or id (case-insensitive)
        // First try exact match (case-insensitive)
        let field = itemData.fields?.find(
          (f) =>
            f.label?.toLowerCase() === fieldName?.toLowerCase() ||
            f.id?.toLowerCase() === fieldName?.toLowerCase() ||
            f.id === fieldName ||
            f.label === fieldName,
        );

        // If not found, try partial match
        if (!field && fieldName) {
          field = itemData.fields?.find(
            (f) =>
              f.label?.toLowerCase().includes(fieldName?.toLowerCase()) ||
              f.id?.toLowerCase().includes(fieldName?.toLowerCase()),
          );
        }

        if (field) {
          return field.value;
        } else if (itemData.fields && itemData.fields.length > 0) {
          // Last resort: return first field (but log a warning)
          console.warn(
            `Field "${fieldName}" not found in 1Password item "${item}". Available fields: ${itemData.fields.map((f) => f.label || f.id).join(', ')}. Using first field.`,
          );
          return itemData.fields[0].value;
        } else {
          throw new Error(`No fields found in 1Password item "${item}"`);
        }
      } catch (fallbackError) {
        // In production (Heroku), 1Password CLI might not be available
        // Log the error but don't crash - return the original value or empty string
        console.error(
          `Failed to resolve 1Password value "${value}": ${error.message}. Fallback also failed: ${fallbackError.message}. ` +
            `If running on Heroku, ensure SALESFORCE_TOKEN is set to the actual token value, not an op:// reference.`,
        );
        // Return empty string to allow the app to continue, but getSalesforceConnection will handle the missing token
        return '';
      }
    }
  }

  // Not a 1Password reference, return as-is
  return value;
}

/**
 * Build a Salesforce connection.
 *
 * Two ways to log in, picked by which env vars are set:
 *
 * 1. OAuth Client Credentials (preferred). Used when SALESFORCE_CLIENT_ID and
 *    SALESFORCE_CLIENT_SECRET are set. Needs an External Client App in Salesforce
 *    with the Client Credentials flow on and a "Run As" user. SALESFORCE_LOGIN_URL
 *    must be the org's My Domain URL (e.g. https://qawolf1.my.salesforce.com);
 *    login.salesforce.com does not accept this grant.
 *
 * 2. SOAP login() with username + password + security token (fallback). Salesforce
 *    is retiring this, and the org already blocks it for users without the
 *    "Use Any API Auth" permission (see DRAGON-13811).
 */
export async function getSalesforceConnection() {
  const loginUrlRaw = process.env.SALESFORCE_LOGIN_URL || 'https://login.salesforce.com';
  const loginUrl = resolve1PasswordValue(loginUrlRaw) || 'https://login.salesforce.com';
  const clientId = resolve1PasswordValue(process.env.SALESFORCE_CLIENT_ID);
  const clientSecret = resolve1PasswordValue(process.env.SALESFORCE_CLIENT_SECRET);

  if (clientId && clientSecret) {
    return connectWithClientCredentials({ loginUrl, clientId, clientSecret });
  }
  return connectWithSoapLogin({ loginUrl });
}

async function connectWithClientCredentials({ loginUrl, clientId, clientSecret }) {
  if (/^https:\/\/(login|test)\.salesforce\.com\/?$/i.test(loginUrl)) {
    throw new Error(
      'Salesforce OAuth client credentials need SALESFORCE_LOGIN_URL set to your My Domain URL ' +
        '(e.g. https://yourorg.my.salesforce.com), not login.salesforce.com or test.salesforce.com.',
    );
  }

  const conn = new jsforce.Connection({
    oauth2: { loginUrl, clientId, clientSecret },
  });

  try {
    await conn.authorize({ grant_type: 'client_credentials' });
    return conn;
  } catch (error) {
    console.error('Salesforce OAuth client credentials login failed:', error.message);
    throw new Error(
      `Salesforce OAuth login failed: ${error.message}. Check SALESFORCE_CLIENT_ID, SALESFORCE_CLIENT_SECRET, ` +
        'SALESFORCE_LOGIN_URL, and that the External Client App has the Client Credentials flow on with a Run As user.',
    );
  }
}

async function connectWithSoapLogin({ loginUrl }) {
  const username = resolve1PasswordValue(process.env.SALESFORCE_EMAIL);
  const password = resolve1PasswordValue(process.env.SALESFORCE_PASSWORD);
  const token = resolve1PasswordValue(process.env.SALESFORCE_TOKEN);

  if (!username || !password) {
    throw new Error(
      'Salesforce credentials not configured. Set SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET (preferred), ' +
        'or SALESFORCE_EMAIL, SALESFORCE_PASSWORD, and SALESFORCE_TOKEN.',
    );
  }

  const conn = new jsforce.Connection({ loginUrl });

  try {
    // Security token is appended to the password for SOAP login.
    await conn.login(username, password + (token || ''));
    return conn;
  } catch (error) {
    console.error('Salesforce login failed:', error.message);

    // jsforce 3 SOAP faults are plain Errors whose message starts with the fault code,
    // so check the message as well as errorCode.
    if (error.errorCode === 'INVALID_LOGIN' || /^INVALID_LOGIN\b/.test(error.message || '')) {
      throw new Error(
        'Salesforce rejected the login (INVALID_LOGIN). If the credentials are correct, check Setup > Login History ' +
          'for this user: the org now blocks SOAP login for users without the "Use Any API Auth" permission. ' +
          'Fix by assigning that permission, or set SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET to use OAuth client credentials.',
      );
    }

    throw error;
  }
}

export function getQuarterName(quarterKey, groupingsDown) {
  if (quarterKey === 'T!T') return 'Total';

  const quarterIndex = parseInt(quarterKey.split('!')[0]);
  const quarter = groupingsDown.groupings[quarterIndex];
  return quarter ? quarter.label : `Quarter ${quarterIndex}`;
}

/**
 * Read the snapshot registry (list of years that have snapshot data).
 * @returns {{ years: number[] }}
 */
export function readSnapshotRegistry() {
  try {
    const raw = readFileSync(REGISTRY_PATH, 'utf8');
    const data = JSON.parse(raw);
    if (Array.isArray(data.years)) {
      return { years: data.years };
    }
  } catch {
    // missing or invalid file
  }
  return { years: [] };
}

/**
 * Add a year to the snapshot registry and persist to disk.
 * @param {number} year
 */
export function addYearToSnapshotRegistry(year) {
  const reg = readSnapshotRegistry();
  if (!reg.years.includes(year)) {
    reg.years.push(year);
    reg.years.sort((a, b) => a - b);
    mkdirSync(SNAPSHOTS_DIR, { recursive: true });
    writeFileSync(REGISTRY_PATH, JSON.stringify(reg, null, 2), 'utf8');
  }
}

export { SNAPSHOTS_DIR };
