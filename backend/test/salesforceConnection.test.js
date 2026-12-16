import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Transport } from 'jsforce/lib/transport.js';
import { getSalesforceConnection } from '../src/projects/salesforce/functions.js';

/**
 * Pins how the dashboard logs in to Salesforce: OAuth client credentials when a
 * client id and secret are set, SOAP login otherwise, and a plain-words error when
 * the org rejects SOAP login (DRAGON-13811). jsforce's HTTP transport is stubbed,
 * so nothing here touches the network.
 */

const SF_KEYS = [
  'SALESFORCE_CLIENT_ID',
  'SALESFORCE_CLIENT_SECRET',
  'SALESFORCE_LOGIN_URL',
  'SALESFORCE_EMAIL',
  'SALESFORCE_PASSWORD',
  'SALESFORCE_TOKEN',
];
const savedEnv = Object.fromEntries(SF_KEYS.map((k) => [k, process.env[k]]));
const realHttpRequest = Transport.prototype.httpRequest;

afterEach(() => {
  for (const k of SF_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  Transport.prototype.httpRequest = realHttpRequest;
});

function setEnv(values) {
  for (const k of SF_KEYS) delete process.env[k];
  Object.assign(process.env, values);
}

test('uses OAuth client credentials when client id and secret are set', async () => {
  setEnv({
    SALESFORCE_CLIENT_ID: 'cid',
    SALESFORCE_CLIENT_SECRET: 'csecret',
    SALESFORCE_LOGIN_URL: 'https://example.my.salesforce.com',
  });
  const calls = [];
  Transport.prototype.httpRequest = async (req) => {
    calls.push({ url: req.url, body: String(req.body ?? '') });
    return {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        access_token: 'tok',
        instance_url: 'https://example.my.salesforce.com',
        id: 'https://login.salesforce.com/id/00Dxx0000000001/005xx0000000001',
        token_type: 'Bearer',
      }),
    };
  };

  const conn = await getSalesforceConnection();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.my.salesforce.com/services/oauth2/token');
  const params = new URLSearchParams(calls[0].body);
  assert.equal(params.get('grant_type'), 'client_credentials');
  assert.equal(params.get('client_id'), 'cid');
  assert.equal(params.get('client_secret'), 'csecret');
  assert.equal(conn.accessToken, 'tok');
  assert.equal(conn.instanceUrl, 'https://example.my.salesforce.com');
});

test('client credentials refuse the generic login.salesforce.com URL', async () => {
  setEnv({ SALESFORCE_CLIENT_ID: 'cid', SALESFORCE_CLIENT_SECRET: 'csecret' });
  await assert.rejects(getSalesforceConnection(), /My Domain URL/);
});

test('explains INVALID_LOGIN from SOAP login and points at the permission', async () => {
  setEnv({
    SALESFORCE_EMAIL: 'user@example.com',
    SALESFORCE_PASSWORD: 'pw',
    SALESFORCE_TOKEN: 'tk',
  });
  Transport.prototype.httpRequest = async () => ({
    statusCode: 500,
    headers: { 'content-type': 'text/xml' },
    body:
      '<soapenv:Envelope><soapenv:Body><soapenv:Fault><faultcode>INVALID_LOGIN</faultcode>' +
      '<faultstring>INVALID_LOGIN: Invalid username, password, security token; or user locked out.</faultstring>' +
      '</soapenv:Fault></soapenv:Body></soapenv:Envelope>',
  });

  await assert.rejects(getSalesforceConnection(), /Use Any API Auth/);
});
