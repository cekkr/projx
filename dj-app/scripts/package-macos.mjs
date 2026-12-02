// Build a standalone, locally signed archive from the installed macOS Electron distribution.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const name = 'projX DJ Set';
const bundleID = 'com.projx.dj';
const root = fileURLToPath(new URL('../', import.meta.url));
const electronRoot = dirname(fileURLToPath(import.meta.resolve('electron/package.json')));
const wsRoot = dirname(fileURLToPath(import.meta.resolve('ws/package.json')));
const audioEntitlements = fileURLToPath(new URL('./macos-audio-input.plist', import.meta.url));
const smoke = process.argv[2] === '--smoke';

function run(program, args, options) {
  execFileSync(program, args, { stdio: 'inherit', ...options });
}

function output(program, args) {
  return execFileSync(program, args, { encoding: 'utf8' }).trim();
}

async function updatePlist(bundle, update) {
  const file = join(bundle, 'Contents', 'Info.plist');
  const metadata = JSON.parse(output('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]));
  update(metadata);
  await writeFile(file, JSON.stringify(metadata));
  run('/usr/bin/plutil', ['-convert', 'xml1', file]);
}

function sign(path, entitlements = []) {
  run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', ...entitlements, path]);
}

function verify(bundle) {
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
}

async function packageApp(stage, runtime, manifest) {
  const bundle = join(stage, `${name}.app`);
  const contents = join(bundle, 'Contents');
  const resources = join(contents, 'Resources');
  const app = join(resources, 'app');
  run('/usr/bin/ditto', [join(runtime, 'Electron.app'), bundle]);
  await rm(join(resources, 'default_app.asar'));
  await mkdir(app);
  run(process.execPath, [join(root, 'scripts', 'build.mjs'), join(app, 'dist')]);
  await writeFile(join(app, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  await Promise.all([
    copyFile(join(runtime, 'LICENSE'), join(resources, 'LICENSE.electron.txt')),
    copyFile(join(runtime, 'LICENSES.chromium.html'), join(resources, 'LICENSES.chromium.html')),
    copyFile(join(wsRoot, 'LICENSE'), join(resources, 'LICENSE.ws.txt')),
  ]);
  await rename(join(contents, 'MacOS', 'Electron'), join(contents, 'MacOS', name));
  await updatePlist(bundle, (plist) => {
    plist.CFBundleDisplayName = name;
    plist.CFBundleExecutable = name;
    plist.CFBundleName = name;
    plist.CFBundleIdentifier = bundleID;
    plist.CFBundleShortVersionString = manifest.version;
    plist.CFBundleVersion = manifest.version;
    plist.LSApplicationCategoryType = 'public.app-category.music';
    plist.NSMicrophoneUsageDescription = 'projX captures music from the audio inputs you select for your DJ set.';
    plist.NSLocalNetworkUsageDescription = 'projX connects to the local party helper you select for your DJ set.';
    delete plist.NSAudioCaptureUsageDescription;
    delete plist.NSBluetoothAlwaysUsageDescription;
    delete plist.NSBluetoothPeripheralUsageDescription;
    delete plist.NSCameraUsageDescription;
    delete plist.NSAppTransportSecurity;
    delete plist.ElectronAsarIntegrity;
  });

  const frameworks = join(contents, 'Frameworks');
  for (const entry of (await readdir(frameworks)).sort()) {
    const component = join(frameworks, entry);
    if (entry.endsWith('.framework')) {
      const current = await realpath(join(component, 'Versions', 'Current'));
      if (entry === 'Electron Framework.framework') {
        const libraries = join(current, 'Libraries');
        for (const library of (await readdir(libraries)).sort()) {
          if (library.endsWith('.dylib')) sign(join(libraries, library));
        }
        sign(join(current, 'Helpers', 'chrome_crashpad_handler'));
      }
      if (entry === 'Squirrel.framework') sign(join(current, 'Resources', 'ShipIt'));
      sign(current);
    }
    if (entry.endsWith('.app')) {
      const executable = basename(entry, '.app');
      const helperName = executable.replace(/^Electron /, `${name} `);
      const role = /\((\w+)\)$/.exec(executable)?.[1].toLowerCase();
      const helper = join(frameworks, `${helperName}.app`);
      await rename(join(component, 'Contents', 'MacOS', executable), join(component, 'Contents', 'MacOS', helperName));
      await updatePlist(component, (plist) => {
        plist.CFBundleDisplayName = helperName;
        plist.CFBundleExecutable = helperName;
        plist.CFBundleName = helperName;
        plist.CFBundleIdentifier = `${bundleID}.helper${role ? `.${role}` : ''}`;
      });
      await rename(component, helper);
      sign(helper);
    }
  }
  sign(bundle, ['--entitlements', audioEntitlements]);
  verify(bundle);
  return bundle;
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('Package the macOS app on a Mac.');
  if (process.argv.length > (smoke ? 3 : 2)) throw new Error('Usage: package-macos.mjs [--smoke]');
  const runtime = join(electronRoot, 'dist');
  const { version: electronVersion } = JSON.parse(await readFile(join(electronRoot, 'package.json'), 'utf8'));
  const installedVersion = await readFile(join(runtime, 'version'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  if (installedVersion.trim() !== electronVersion) {
    throw new Error(`Install the pinned Electron runtime first: node ${join(electronRoot, 'install.js')}`);
  }
  const architecture = output('/usr/bin/lipo', ['-archs', join(runtime, 'Electron.app', 'Contents', 'MacOS', 'Electron')]);
  const expected = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  if (!architecture.split(' ').includes(expected)) throw new Error(`The Electron runtime cannot run as ${expected}.`);
  const target = architecture.includes(' ') ? 'universal' : process.arch;
  const { name: packageName, version, main } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const manifest = { name: packageName, productName: name, version, main };
  const destination = join(root, 'build');
  const file = `${name}-${version}-macos-${target}.zip`;
  await mkdir(destination, { recursive: true });
  const stage = await mkdtemp(join(destination, '.package-'));
  try {
    const bundle = await packageApp(stage, runtime, manifest);
    const archive = join(stage, file);
    run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, archive]);
    const scratch = await mkdtemp(join(tmpdir(), 'projx-dj-package-'));
    try {
      run('/usr/bin/ditto', ['-x', '-k', archive, scratch]);
      const packaged = join(scratch, basename(bundle));
      verify(packaged);
      if (smoke) {
        run(join(packaged, 'Contents', 'MacOS', name), ['--smoke-test', '--expect-packaged', `--user-data-dir=${join(scratch, 'profile')}`], {
          cwd: scratch, timeout: 60_000,
        });
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    await rename(archive, join(destination, file));
    console.log(`dj-app: packaged ${join(destination, file)}`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

await main();
