import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const venv = path.join(root, 'sidecar', '.venv');
const python = path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const target = `${process.platform}-${process.arch}`;
if (!['darwin-arm64', 'darwin-x64', 'win32-x64'].includes(target)) {
  throw new Error(`Unsupported build host ${target}; use native Windows x64 or macOS arm64/x64.`);
}
function run(command, args, extra = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...extra });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed with exit ${result.status}`);
}
// The Wi-Fi tunnel needs Python 3.13+: older versions fall back to sslpsk, which
// cannot select TLS-PSK ciphers with current OpenSSL, so Wi-Fi fails at handshake.
// macOS's /usr/bin/python3 is 3.9, so never trust a bare python3 bootstrap.
function pythonVersion(command) {
  const result = spawnSync(command, ['-c', 'import sys; print(sys.version_info[0] * 100 + sys.version_info[1])'], { encoding: 'utf8' });
  return result.status === 0 ? Number(result.stdout.trim()) : 0;
}
if (existsSync(python) && pythonVersion(python) < 313) {
  console.log('Recreating sidecar/.venv: it was built with Python older than 3.13.');
  rmSync(venv, { recursive: true, force: true });
}
if (!existsSync(python)) {
  const candidates = process.env.GHOST_BUILD_PYTHON ? [process.env.GHOST_BUILD_PYTHON]
    : process.platform === 'win32' ? ['python'] : ['python3.13', 'python3.14', 'python3'];
  const bootstrap = candidates.find((candidate) => pythonVersion(candidate) >= 313);
  if (!bootstrap) throw new Error('Python 3.13+ is required to build the iPhone sidecar (e.g. uv python install 3.13); set GHOST_BUILD_PYTHON.');
  run(bootstrap, ['-m', 'venv', venv]);
}
if (!process.argv.includes('--skip-install')) {
  // Intel Macs build cryptography from source. Link OpenSSL statically so the
  // frozen app cannot pick up sslpsk's different libcrypto with the same name.
  run(python, ['-m', 'pip', 'install', '-r', 'sidecar/requirements-build.txt'], {
    env: { ...process.env, ...(target === 'darwin-x64' ? { OPENSSL_STATIC: '1' } : {}) },
  });
}
const dist = path.join(root, 'resources', 'ios', target);
const work = path.join(root, 'sidecar', 'build', target);
mkdirSync(work, { recursive: true });
// Confine PyInstaller's build cache to the project too.
run(python, ['-m', 'PyInstaller', '--noconfirm', '--clean', '--onedir', '--name', 'ghost-ios',
  '--distpath', dist, '--workpath', work, '--specpath', work,
  '--recursive-copy-metadata', 'pymobiledevice3', '--collect-data', 'pymobiledevice3',
  '--collect-data', 'developer_disk_image', '--collect-data', 'pytun_pmd3',
  '--hidden-import', 'pymobiledevice3.osu.posix_util',
  '--hidden-import', 'pymobiledevice3.osu.win_util',
  'sidecar/ios_bridge.py'],
  { env: { ...process.env, PYINSTALLER_CONFIG_DIR: path.join(root, 'sidecar', 'build', 'cache') } });
const executable = path.join(dist, 'ghost-ios', process.platform === 'win32' ? 'ghost-ios.exe' : 'ghost-ios');
// Import + protocol smoke test, deliberately no USB discovery or device commands.
const smoke = spawnSync(executable, [], { encoding: 'utf8', timeout: 30000,
  input: '{"id":1,"method":"status","params":{}}\n{"id":2,"method":"shutdown","params":{}}\n' });
if (smoke.error || smoke.status !== 0) throw new Error(`Bundled sidecar smoke test failed: ${smoke.error || smoke.stderr}`);
const status = smoke.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((item) => item.id === 1);
if (!status?.ok || !status.result?.available) throw new Error(`Bundled sidecar returned invalid status: ${smoke.stdout}`);
const lock = spawnSync(python, ['-m', 'pip', 'freeze'], { encoding: 'utf8' });
writeFileSync(path.join(dist, 'build-dependencies.txt'), lock.stdout);
const bridgeSha256 = createHash('sha256').update(readFileSync(path.join(root, 'sidecar', 'ios_bridge.py'))).digest('hex');
// The pin in sidecar/requirements.txt is the one source of the version (check-resources.mjs reads it too).
const pinned = readFileSync(path.join(root, 'sidecar', 'requirements.txt'), 'utf8').match(/^pymobiledevice3==([^\s]+)$/m)?.[1];
if (!pinned || !lock.stdout.split(/\r?\n/).includes(`pymobiledevice3==${pinned}`)) {
  throw new Error(`The sidecar venv does not hold the pinned pymobiledevice3 ${pinned}.`);
}
writeFileSync(path.join(dist, 'build-info.json'), JSON.stringify({ target, pymobiledevice3: pinned,
  builtAt: new Date().toISOString(), protocolVersion: 1, bridgeSha256 }, null, 2));
console.log(`Built and verified iPhone sidecar: ${executable}`);
