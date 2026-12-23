// Opus reference for the codec experiment (CODEC_EXPERIMENTS.md): the DJ app's Electron round-trips mono
// float32 PCM through WebCodecs' Opus encoder and decoder, headless. Arguments: a JSON file of jobs
// ({ input, output, kbps, frameMs }, { kind: 'delay', ... } for the codec-delay experiment, or
// { kind: 'packets', ... } for the playback experiment); prints one JSON line per job. Development tool only.
const { app, BrowserWindow } = require('electron');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
  await window.loadFile(join(__dirname, 'page.html'));
  const jobs = JSON.parse(readFileSync(process.argv[process.argv.length - 1], 'utf8'));
  for (const job of jobs) console.log(JSON.stringify(await window.webContents.executeJavaScript(`${job.kind ?? 'run'}(${JSON.stringify(job)})`)));
  app.quit();
});
