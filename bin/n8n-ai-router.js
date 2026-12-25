#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { Account } from '../src/account.js';
import { Auth } from '../src/auth.js';
import { collectResponse, fromChat, toChat, untilDone } from '../src/convert.js';
import { createDashboard } from '../src/dashboard.js';
import { Database } from '../src/database.js';
import { Keys } from '../src/keys.js';
import { createServer } from '../src/server.js';
import { readEvents } from '../src/sse.js';
import { Store } from '../src/store.js';
import { Upstream } from '../src/upstream.js';

const HELP = `n8n-ai-router <command>

  login              Sign in with ChatGPT in the browser
  login --paste      Sign in from a server: use any browser, then paste the address
  serve              Start the API and the dashboard (HOST=127.0.0.1, PORT=4100)
  test [model]       Send one short request with your ChatGPT plan
  models             List the models your account can use
  status             Show the account, address and settings folder
  key [--rotate]     Show the first API key, or replace it; make others in the dashboard
  reset-account      Remove the dashboard account, for a forgotten password; API keys stay
  logout [--forget]  Sign out; --forget also allows another account
`;

const store = new Store();
const auth = new Auth(store);
const upstream = new Upstream(auth);
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 4100);
const [command, ...args] = process.argv.slice(2);

/** The API keys, with the one from config.json listed as the first. */
async function openKeys() {
  const database = new Database(store.dir);
  const keys = new Keys(database);
  keys.syncFirst((await store.config()).apiKey);
  return { database, keys };
}

function openBrowser(url) {
  console.log(`Continue with ChatGPT in your browser. If it does not open, visit:\n\n${url}\n`);
  const opener = { darwin: 'open', win32: 'explorer' }[process.platform] ?? 'xdg-open';
  spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function showUrl(url) {
  console.log(`1. Open this address in any browser and continue with ChatGPT:\n\n${url}\n`);
  console.log('2. The browser then shows a page on 127.0.0.1 that cannot be reached. That is expected.');
  console.log('3. Copy the full address of that page and paste it here.\n');
}

async function askAddress() {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await terminal.question('Address: ');
  } finally {
    terminal.close();
  }
}

const commands = {
  async login() {
    const { email } = await auth.login(args.includes('--paste') ? { open: showUrl, paste: askAddress } : { open: openBrowser });
    console.log(`Signed in as ${email}. Requests now use your ChatGPT plan.`);
    console.log('Manage usage: https://chatgpt.com/settings/usage');
  },

  async serve() {
    const { database, keys } = await openKeys();
    if (!(await store.credentials())?.access_token) console.warn('Not signed in yet. Run "n8n-ai-router login".');
    const server = createServer({
      upstream,
      keys,
      dashboard: createDashboard({ account: new Account(database), keys, upstream, credentials: () => store.credentials() }),
      log: (entry) =>
        entry.error
          ? console.error(entry.error)
          : console.log(`${new Date().toISOString()} ${entry.method} ${entry.path} ${entry.status} ${entry.ms}ms ${entry.model ?? ''}`),
    });
    server.on('error', (error) => {
      console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Set PORT to another one.` : error.message);
      process.exit(1);
    });
    server.listen(port, host, () => {
      console.log(`Base URL:  http://${host}:${port}/v1\nDashboard: http://${host}:${port}\nAPI key:   run "n8n-ai-router key"`);
    });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        server.close(() => process.exit(0));
        server.closeIdleConnections();
        setTimeout(() => process.exit(0), 10_000).unref();
      });
    }
  },

  async test() {
    const model = args[0] ?? (await upstream.models())[0];
    const { request } = fromChat({ model, messages: [{ role: 'user', content: 'Reply with exactly: router works' }] });
    const response = await collectResponse(untilDone(readEvents(await upstream.respond(request, AbortSignal.timeout(120_000)))));
    console.log(`${model}: ${toChat(response, { model }).choices[0].message.content}`);
  },

  async models() {
    console.log((await upstream.models()).join('\n'));
  },

  async status() {
    const credentials = await store.credentials();
    console.log(`Account:  ${credentials?.access_token ? credentials.email : 'not signed in'}`);
    console.log(`Base URL: http://${host}:${port}/v1\nFolder:   ${store.dir}`);
  },

  async key() {
    if (args.includes('--rotate')) await store.rotateApiKey();
    const { keys } = await openKeys();
    if (!keys.list().some((key) => key.first)) {
      throw new Error('The first API key was revoked in the dashboard. Run "n8n-ai-router key --rotate" to make a new one.');
    }
    console.log((await store.config()).apiKey);
  },

  async 'reset-account'() {
    const { database } = await openKeys();
    console.log(database.removeAccount() ? 'Dashboard account removed. Open the dashboard to register again.' : 'There is no dashboard account.');
  },

  async logout() {
    const revoked = await auth.logout({ forget: args.includes('--forget') });
    console.log('Signed out on this computer.');
    if (!revoked) console.log('OpenAI did not confirm it. Disconnect the app in ChatGPT Settings to be sure.');
  },
};

if (!Object.hasOwn(commands, command ?? '')) {
  console.log(HELP);
  process.exitCode = command && command !== 'help' && command !== '--help' ? 1 : 0;
} else {
  try {
    await commands[command]();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
