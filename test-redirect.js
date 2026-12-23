// Host-based 301 from getsacreceptionist.com aliases to the canonical domain.
process.env.NODE_ENV = 'test';
process.env.SKIP_SIGNATURE_CHECK = 'true';
process.env.CLIENTS_JSON = JSON.stringify({
  '+15550001111': {
    name: 'ABC Heating & Air',
    ownerPhone: '+15559998888',
    timezone: 'America/Los_Angeles',
  },
});

const http = require('http');
const { app } = require('./server');

function request({ host, path, headers = {}, method = 'GET' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: 3994,
      path,
      method,
      headers: { Host: host, ...headers },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({
        status: res.statusCode,
        location: res.headers.location || '',
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function redirectedTo(result, expected) {
  return result.status === 301 && result.location === expected;
}

function stayedOnHost(result) {
  return result.status !== 301 && !/^https:\/\/sacaireceptionist\.com/i.test(result.location);
}

(async () => {
  const server = app.listen(3994);
  const results = {};

  results.root = redirectedTo(
    await request({ host: 'getsacreceptionist.com', path: '/' }),
    'https://sacaireceptionist.com/'
  );

  results.pathAndQuery = redirectedTo(
    await request({ host: 'getsacreceptionist.com', path: '/some/path?foo=bar' }),
    'https://sacaireceptionist.com/some/path?foo=bar'
  );

  results.wwwPathAndQuery = redirectedTo(
    await request({ host: 'www.getsacreceptionist.com', path: '/test?a=1' }),
    'https://sacaireceptionist.com/test?a=1'
  );

  results.uppercaseHost = redirectedTo(
    await request({ host: 'GETSACRECEPTIONIST.COM', path: '/About' }),
    'https://sacaireceptionist.com/About'
  );

  results.hostWithPort = redirectedTo(
    await request({ host: 'getsacreceptionist.com:443', path: '/pricing?x=1' }),
    'https://sacaireceptionist.com/pricing?x=1'
  );

  results.wwwUppercaseWithPort = redirectedTo(
    await request({ host: 'WWW.GETSACRECEPTIONIST.COM:443', path: '/test?a=1' }),
    'https://sacaireceptionist.com/test?a=1'
  );

  results.canonicalHost = stayedOnHost(
    await request({ host: 'sacaireceptionist.com', path: '/health' })
  );
  results.canonicalHealth200 = (await request({ host: 'sacaireceptionist.com', path: '/health' })).status === 200;

  results.onrenderHost = stayedOnHost(
    await request({ host: 'backendaiassist.onrender.com', path: '/health' })
  );
  results.onrenderHealth200 = (await request({ host: 'backendaiassist.onrender.com', path: '/health' })).status === 200;

  results.localhost = stayedOnHost(
    await request({ host: 'localhost', path: '/health' })
  );
  results.localhostHealth200 = (await request({ host: 'localhost:3994', path: '/health' })).status === 200;

  const spoofedForwarded = await request({
    host: 'sacaireceptionist.com',
    path: '/health',
    headers: { 'X-Forwarded-Host': 'getsacreceptionist.com' },
  });
  results.canonicalIgnoresSpoofedForwardedHost = spoofedForwarded.status === 200;

  const multiValueHost = await request({
    host: 'getsacreceptionist.com, evil.com',
    path: '/',
  });
  results.multiValueHostNotRedirected = stayedOnHost(multiValueHost);

  const spoofedOnrenderForwarded = await request({
    host: 'backendaiassist.onrender.com',
    path: '/health',
    headers: { 'X-Forwarded-Host': 'getsacreceptionist.com' },
  });
  results.onrenderIgnoresSpoofedForwardedHost = spoofedOnrenderForwarded.status === 200;

  const multiForwarded = await request({
    host: 'localhost',
    path: '/health',
    headers: { 'X-Forwarded-Host': 'getsacreceptionist.com, evil.com' },
  });
  results.multiValueForwardedHostNotRedirected = multiForwarded.status === 200;

  const doubleSlash = await request({ host: 'getsacreceptionist.com', path: '//evil.com' });
  results.doubleSlashStaysOnCanonical =
    doubleSlash.status === 301 &&
    doubleSlash.location.startsWith('https://sacaireceptionist.com/') &&
    !doubleSlash.location.startsWith('https://evil.com') &&
    !/^https?:\/\/evil\.com/i.test(doubleSlash.location) &&
    doubleSlash.location !== 'https://evil.com' &&
    !doubleSlash.location.includes('://evil.com');

  const webhook = await request({
    host: 'sacaireceptionist.com',
    path: '/voice',
    method: 'POST',
  });
  results.canonicalWebhookNotRedirected = webhook.status !== 301;

  console.log(results);
  const pass = Object.values(results).every(Boolean);
  console.log(pass ? 'PASS' : 'FAIL');
  server.close();
  process.exit(pass ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
