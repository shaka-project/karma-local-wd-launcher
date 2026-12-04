/*! @license
 * Karma Local WebDriver Launcher
 * Copyright 2022 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview
 *
 * Launches local web browsers using WebDriver, to enable screenshots and other
 * advanced tests to be executed in-browser.  If you don't need WebDriver to
 * enable some test scenario in Karma, you can just use typical local browser
 * launchers.
 *
 * Supports Chrome, Firefox, and Safari.
 */

const {execFileSync, spawn} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {pathToFileURL} = require('url');
const wd = require('wd');
const which = require('which');
const _ = require('lodash');

const {installWebDrivers} = require('webdriver-installer');

const DRIVER_CACHE = path.join(os.homedir(), '.webdriver-installer-cache');
fs.mkdirSync(DRIVER_CACHE, {recursive: true});

// Delay on startup to allow the WebDriver server to start.
const WEBDRIVER_STARTUP_DELAY_SECONDS = 2;

// If it takes longer than this to close our WebDriver session, give up.
const CLOSE_WEBDRIVER_SESSION_TIMEOUT_SECONDS = 5;

let driversInstalledPromise = null;

// Map nodejs OS names to Selenium platform names.
const PLATFORM_MAP = {
  'darwin': 'Mac',
  'win32': 'Windows',
  'linux': 'Linux',
};

function mergeOptions(base, custom) {
  // _.mergeWith modifies the first argument, so clone the base structure first.
  const output = _.cloneDeep(base);
  return _.mergeWith(output, custom,
      // Concatenate arrays instead of overwriting them.
      (objValue, srcValue) => {
        if (Array.isArray(objValue)) {
          return objValue.concat(srcValue);
        }
      });
}

// Subclasses must define these static members:
//  - BROWSER_NAME: browser name as presented to WebDriver
//  - LAUNCHER_NAME: launcher name as presented to Karma
//  - EXTRA_WEBDRIVER_SPECS: an object containing any extra WebDriver specs
//  - getDriverArgs(port): take port as string, return driver command arguments
// Subclasses may define this static member:
//  - prepareSession(spec, log): called before each WebDriver session starts
//    with a copy of the session's spec.  Returns (a Promise resolving to)
//    {spec, cleanup}, where spec
//    is the spec to use for this session, and cleanup() is called once the
//    session and the browser have been closed.
const LocalWebDriverBase = function(baseBrowserDecorator, args, logger) {
  baseBrowserDecorator(this);

  this.name = `${this.constructor.LAUNCHER_NAME} via WebDriver`;
  const log = logger.create(this.name);

  this.browserName = this.constructor.BROWSER_NAME;

  const port = Math.floor((Math.random() * 1000)) + 4000;

  // Called by the base class to get arguments to pass to the driver command.
  this._getOptions = () => this.constructor.getDriverArgs(port.toString());

  const config = {
    protocol: 'http:',
    hostname: '127.0.0.1',
    port,
    pathname: '/'
  };

  log.debug('config:', JSON.stringify(config));

  const extraSpecs = mergeOptions(
      this.constructor.EXTRA_WEBDRIVER_SPECS,
      args.config);
  log.debug('extraSpecs:', extraSpecs);

  // These names ("browser" and "spec") are needed for compatibility with
  // karma-webdriver-launcher.
  this.browser = wd.remote(config);
  this.spec = {
    browserName: this.browserName.toLowerCase(),
    platform: PLATFORM_MAP[os.platform()],
    // This is necessary for safaridriver:
    allowW3C: true,
    // This allows extra configuration for headless variants:
    ...extraSpecs,
  };

  this.browser.on('status', (info) => {
    log.debug('Status: ' + info);
  });

  this.browser.on('command', (eventType, command, response) => {
    log.debug('[command] ' + eventType + ' ' + command + ' ' + (response || ''));
  });

  this.browser.on('http', (meth, path, data) => {
    log.debug('[http] ' + meth + ' ' + path + ' ' + (data || ''));
  });

  // Cleanup for the current session, from the subclass's prepareSession().
  this.sessionCleanup_ = null;

  this.on('start', async (url) => {
    await delay(WEBDRIVER_STARTUP_DELAY_SECONDS);

    let spec = this.spec;
    const prepareSession = this.constructor.prepareSession;
    if (prepareSession) {
      const session = await prepareSession(_.cloneDeep(this.spec), log);
      spec = session.spec;
      this.sessionCleanup_ = session.cleanup;
    }

    this.browser.init(spec, (error) => {
      if (error) {
        log.error(`Could not connect to ${this.browserName} WebDriver`);
        log.error(error);
      } else {
        log.debug(`Connected to ${this.browserName} WebDriver`);
        log.debug('Connecting to ' + url);
        this.browser.get(url);
      }
    });
  });

  // The base decorators will listen for the 'kill' event to close the process
  // for the driver.  Once that happens, we can no longer stop the webdriver
  // connection and close the open browser window.  There is no way to register
  // a listener ahead of the base class's, so to shut down the browser
  // properly, we need to reimplement all the methods that could trigger a
  // 'kill' event.
  this.kill = async () => {
    this.state = 'BEING_KILLED';
    await this.stopWebdriver_();
  };

  this.forceKillOperation_ = null;

  this.forceKill = async () => {
    // Don't nest force-kill operations.  If forceKill() was already called,
    // just return the same Promise again.
    if (this.state == 'BEING_FORCE_KILLED') {
      return this.forceKillOperation_;
    }

    this.state = 'BEING_FORCE_KILLED';
    this.forceKillOperation_ = this.stopWebdriver_();
    await this.forceKillOperation_;
  };

  const originalStart = this.start;
  let previousUrl = null;

  this.start = async (url) => {
    // If we haven't installed drivers yet in this session, start the
    // installation process now.
    if (!driversInstalledPromise) {
      driversInstalledPromise =
          installWebDrivers(DRIVER_CACHE, /* logging= */ log.level == 'DEBUG');
    }

    // Wait for drivers to be installed for all local browsers.
    try {
      await driversInstalledPromise;
    } catch (e) {
      log.error('Failed to install drivers:', e);
    }

    previousUrl = url;
    originalStart.call(this, url);
  };

  const originalOnProcessExit = this._onProcessExit;
  this._onProcessExit = (code, signal, errorOutput) => {
    originalOnProcessExit.call(this, code, signal, errorOutput);

    if (code == -1 && errorOutput.includes('Can not find')) {
      // Failed to find the driver.  Is it in the cache?  Debug to help the
      // user find out what's wrong.
      try {
        const contents = fs.readdirSync(DRIVER_CACHE);
        log.error(
          `Failed to find driver for ${this.browserName}`);
        log.error(
          `${DRIVER_CACHE} contains:`, JSON.stringify(contents, null, '  '));
      } catch (error) {}
    }
  };

  this.restart = async () => {
    if (this.state == 'BEING_FORCE_KILLED') {
      return;
    }

    this.state = 'RESTARTING';
    await this.stopWebdriver_();

    if (this.state != 'BEING_FORCE_KILLED') {
      log.debug(`Restarting ${this.name}`)
      this.start(previousUrl);
    }
  };

  this.stopWebdriver_ = async () => {
    if (this.browser) {
      // If it takes too long to close the session, give up and move on.
      await Promise.race([
        delay(CLOSE_WEBDRIVER_SESSION_TIMEOUT_SECONDS),
        new Promise(resolve => this.browser.quit(resolve)),
      ]);
    }

    if (this.sessionCleanup_) {
      const cleanup = this.sessionCleanup_;
      this.sessionCleanup_ = null;
      try {
        cleanup();
      } catch (error) {
        log.warn('Failed to clean up the session:', error);
      }
    }

    // Now that the driver connection and browser are closed (or have timed
    // out), emit the signal that shuts down the driver executable.
    await this.emitAsync('kill');

    this.state = 'FINISHED';
  };
}

async function delay(seconds) {
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

// Generate a subclass of LocalWebDriverBase and return it.
function generateSubclass(
    browserName, launcherName, driverCommand, getDriverArgs,
    extraWebDriverSpecs={}) {
  if (driverCommand[0] == '/') {
    // Absolute path.  Keep it.
  } else {
    // File name.  Assume it will be found in our driver cache.
    driverCommand = path.join(DRIVER_CACHE, driverCommand);
  }

  // Karma will not use "new" to construct our class, so it can't be a true ES6
  // class.  Use the old function syntax instead.
  const subclass = function(baseBrowserDecorator, args, logger) {
    LocalWebDriverBase.call(this, baseBrowserDecorator, args, logger);
  };

  // These are needed by our base class, LocalWebDriverBase.
  subclass.BROWSER_NAME = browserName;
  subclass.LAUNCHER_NAME = launcherName;
  subclass.EXTRA_WEBDRIVER_SPECS = extraWebDriverSpecs;
  subclass.getDriverArgs = getDriverArgs;

  // These are needed by Karma's base class for command-based launchers, and
  // will also facilitate auto-detection of available browsers by Shaka Player:
  const anyPathSeparator = /[\/\\]/;  // Windows (backslash) or POSIX (slash)
  const driverCommandName = driverCommand.split(anyPathSeparator).pop();
  subclass.prototype.ENV_CMD =
      driverCommandName.toUpperCase().replace('-', '_') + '_PATH';
  subclass.prototype.DEFAULT_CMD = {
    linux: driverCommand,
    darwin: driverCommand,
    win32: driverCommand + '.exe',
  };

  // This configures Karma's dependency injection system:
  subclass.$inject = ['baseBrowserDecorator', 'args', 'logger'];

  return subclass;
}

function generateSafariDriver(name, device = 'mac', simulator = false) {
  const config = device == 'mac' ? {} : {
    platformName: 'iOS',
    'safari:deviceType': device,
    'safari:useSimulator': simulator,
  };
  return generateSubclass('Safari', name,
      '/usr/bin/safaridriver',
      (port) => ['--port=' + port],
      config);
}

const LocalWebDriverChrome = generateSubclass(
    'Chrome', 'Chrome',
    'chromedriver',
    (port) => ['--port=' + port]);

const LocalWebDriverChromeHeadless = generateSubclass(
    'Chrome', 'ChromeHeadless',
    'chromedriver',
    (port) => ['--port=' + port],
    {
      'goog:chromeOptions': {
        args: [
          '--headless',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
        ],
      },
    });

const LocalWebDriverChromeAndroid = generateSubclass(
    'Chrome', 'ChromeAndroid',
    'chromedriver-android',
    (port) => ['--port=' + port],
    {
      'goog:chromeOptions': {
        'androidPackage': 'com.android.chrome',
      },
    });

// If a binary is found with the name "microsoft-edge" in the PATH, specify
// that explicitly.  This works around the following edgedriver bug:
// https://github.com/MicrosoftEdge/EdgeWebDriver/issues/102#issuecomment-1710724173
const edgeOptions = {};
let edgeBinary = which.sync('microsoft-edge', {nothrow: true});

if (!edgeBinary) {
  // Since v120 or v121, msedgedriver always fails if you do not specify the
  // Edge binary path.  Assume some platform-specific defaults.  Only use these
  // paths if they exist.
  switch (os.platform()) {
    case 'darwin':
      edgeBinary = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
      break;
    case 'win32':
      edgeBinary = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
      break;
    case 'linux':
      edgeBinary = '/opt/microsoft/msedge/microsoft-edge';
      break;
  }

  // If that platform-specific binary doesn't exist, don't try to use it.
  if (edgeBinary && !fs.existsSync(edgeBinary)) {
    edgeBinary = null;
  }
}

if (edgeBinary) {
  edgeOptions['ms:edgeOptions'] = {
    binary: edgeBinary,
  };
}

const LocalWebDriverEdge = generateSubclass(
    'MSEdge', 'MSEdge',
    'msedgedriver',
    (port) => ['--port=' + port],
    edgeOptions);

const LocalWebDriverEdgeHeadless = generateSubclass(
    'MSEdge', 'MSEdgeHeadless',
    'msedgedriver',
    (port) => ['--port=' + port],
    mergeOptions(edgeOptions, {
      'ms:edgeOptions': {
        args: [
          '--headless',
          '--disable-gpu',
        ],
      },
    }));

const LocalWebDriverFirefox = generateSubclass(
    'Firefox', 'Firefox',
    'geckodriver',
    (port) => ['-p', port],
    {
      'moz:firefoxOptions': {
        prefs: {
          'media.eme.enabled': true,
          'media.gmp-manager.updateEnabled': true,
          'media.gmp-widevinecdm.enabled': true,
          'media.gmp-widevinecdm.visible': true,
        },
      },
    });

const LocalWebDriverFirefoxHeadless = generateSubclass(
    'Firefox', 'FirefoxHeadless',
    'geckodriver',
    (port) => ['-p', port],
    {
      'moz:firefoxOptions': {
        prefs: {
          'media.eme.enabled': true,
          'media.gmp-manager.updateEnabled': true,
          'media.gmp-widevinecdm.enabled': true,
          'media.gmp-widevinecdm.visible': true,
        },
        args: [
          '-headless',
        ],
      },
    });

// Opera binary detection
const operaOptions = {};
let operaBinary = which.sync('opera', {nothrow: true});

const operaPaths = {
  darwin: [
    '/Applications/Opera.app/Contents/MacOS/Opera',
    '/Applications/Opera Stable.app/Contents/MacOS/Opera',
  ],
  win32: [
    'C:\\Program Files\\Opera\\opera.exe',
    'C:\\Program Files (x86)\\Opera\\opera.exe',
    `C:\\Users\\${os.userInfo().username}\\AppData\\Local\\Programs\\Opera\\opera.exe`,
  ],
  linux: [
    '/snap/bin/opera',
    '/usr/bin/opera',
    '/var/lib/flatpak/exports/bin/com.opera.Opera',
  ],
};

if (!operaBinary && operaPaths[os.platform()]) {
  for (const p of operaPaths[os.platform()]) {
    if (fs.existsSync(p)) {
      operaBinary = p;
      break;
    }
  }
}

if (operaBinary) {
  operaOptions['goog:chromeOptions'] = {
    binary: operaBinary,
  };
}

// OperaDriver releases often lag behind Opera releases, and the driver refuses
// to start a browser with a different major version.  Since installers always
// give us the latest Opera, skip that check rather than fail every session
// until a matching driver is released.
function getOperaDriverArgs(port) {
  return ['--port=' + port, '--disable-build-check'];
}

// Unlike Chrome and Edge, Opera does not ship the Widevine CDM.  Its component
// updater downloads the CDM into the user profile some seconds after startup.
// The driver gives every session a new, empty profile, so the CDM would always
// be missing when the tests check for DRM support.  To avoid that, give every
// session a new profile that already contains the CDM, taken from our cache or
// from the user's own Opera profile, and cache the one in the session's
// profile when the session ends, so the next session can use it.  If there is
// no CDM anywhere (for example, on a CI machine where Opera was just
// installed), run Opera once on the new profile to download it.
const OPERA_WIDEVINE_CACHE = path.join(DRIVER_CACHE, 'opera-widevine-cdm');

// How long to wait for Opera to download the Widevine CDM.  Karma gives up on
// a browser that does not connect within its capture timeout (one minute by
// default), so this must leave time for the session itself to start.
const OPERA_WIDEVINE_DOWNLOAD_TIMEOUT_SECONDS = 40;

// Opera only downloads the CDM when a page asks for Widevine, so open a page
// that keeps asking until it gets it.  A file: URL is a secure context, which
// EME requires.
const OPERA_WIDEVINE_PAGE = `<!DOCTYPE html>
<script>
function request() {
  navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{
    initDataTypes: ['cenc'],
    videoCapabilities: [{contentType: 'video/mp4; codecs="avc1.42E01E"'}],
  }]).catch(() => setTimeout(request, 1000));
}
request();
</script>
`;

// How long to wait for Opera to exit after downloading the CDM.
const OPERA_EXIT_TIMEOUT_SECONDS = 15;

const OPERA_PROFILE_DIRS = {
  darwin: [
    path.join(os.homedir(),
        'Library', 'Application Support', 'com.operasoftware.Opera'),
  ],
  win32: [
    path.join(process.env.APPDATA || '', 'Opera Software', 'Opera Stable'),
  ],
  linux: [
    path.join(os.homedir(), '.config', 'opera'),
    path.join(os.homedir(), 'snap', 'opera', 'current', '.config', 'opera'),
    path.join(os.homedir(), '.var', 'app', 'com.opera.Opera', 'config',
        'opera'),
  ],
};

// A Snap package has a private /tmp, so a profile created in the system's
// temporary folder would not be the one Opera uses, and the driver would not
// find the DevToolsActivePort file Opera writes into it.  The Snap's "common"
// folder is visible to both.
function getOperaProfileParent() {
  if (operaBinary && operaBinary.startsWith('/snap/')) {
    const snapCommon = path.join(os.homedir(), 'snap', 'opera', 'common');
    fs.mkdirSync(snapCommon, {recursive: true});
    return snapCommon;
  }
  return os.tmpdir();
}

// True if the folder holds an installed CDM: a version folder with a manifest.
function hasWidevineCdm(dir) {
  try {
    return fs.readdirSync(dir).some((version) =>
      fs.existsSync(path.join(dir, version, 'manifest.json')));
  } catch (error) {
    return false;
  }
}

// Returns the IDs of the processes whose command line contains the given text.
function findProcesses(text) {
  try {
    if (os.platform() == 'win32') {
      const output = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | ' +
        'Where-Object { $_.CommandLine -and ' +
        '$_.CommandLine.Contains($env:KARMA_OPERA_PROFILE) } | ' +
        'ForEach-Object { $_.ProcessId }',
      ], {env: {...process.env, KARMA_OPERA_PROFILE: text}});
      return output.toString().split(/\s+/).filter(Boolean).map(Number);
    }
    const output = execFileSync('pgrep', ['-f', '--', text]);
    return output.toString().split(/\s+/).filter(Boolean).map(Number);
  } catch (error) {
    // pgrep exits with an error when nothing matches.
    return [];
  }
}

// Stops every process using the given profile.  The command we run may only
// launch the real browser and exit (as Opera does on Windows), so find the
// processes by their command line rather than by the PID we started.
async function stopOperaProcesses(profile, log) {
  const deadline = Date.now() + OPERA_EXIT_TIMEOUT_SECONDS * 1000;
  let signal = 'SIGTERM';
  while (Date.now() < deadline) {
    const pids = findProcesses(profile);
    if (!pids.length) {
      return;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch (error) {}
    }
    await delay(1);
    // Ask nicely once, then insist.
    signal = 'SIGKILL';
  }
  log.warn('Opera did not exit after downloading the Widevine CDM');
}

// Runs Opera on the profile until its component updater has installed the
// Widevine CDM there, or until we give up.
async function downloadOperaWidevineCdm(profile, args, log) {
  if (!operaBinary) {
    return;
  }

  log.info('Running Opera once to download the Widevine CDM...');
  const profileCdm = path.join(profile, 'WidevineCdm');
  const page = path.join(profile, 'karma-widevine.html');
  fs.writeFileSync(page, OPERA_WIDEVINE_PAGE);
  const opera = spawn(operaBinary, args.concat([
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    pathToFileURL(page).href,
  ]), {stdio: 'ignore'});
  opera.on('error', (error) => {
    log.warn('Failed to run Opera:', error);
  });

  const deadline = Date.now() + OPERA_WIDEVINE_DOWNLOAD_TIMEOUT_SECONDS * 1000;
  while (Date.now() < deadline && !hasWidevineCdm(profileCdm)) {
    await delay(1);
  }

  if (hasWidevineCdm(profileCdm)) {
    log.info('Opera downloaded the Widevine CDM');
  } else {
    log.warn('Opera did not download the Widevine CDM in time');
  }

  await stopOperaProcesses(profile, log);
  fs.rmSync(page, {force: true});
}

async function prepareOperaSession(spec, log) {
  const profile = fs.mkdtempSync(
      path.join(getOperaProfileParent(), 'karma-opera-'));
  const profileCdm = path.join(profile, 'WidevineCdm');

  spec['goog:chromeOptions'] = spec['goog:chromeOptions'] || {};
  const args = spec['goog:chromeOptions'].args || [];

  const sources = [OPERA_WIDEVINE_CACHE].concat(
      (OPERA_PROFILE_DIRS[os.platform()] || []).map(
          (dir) => path.join(dir, 'WidevineCdm')));
  const source = sources.find(hasWidevineCdm);
  if (source) {
    log.debug('Copying the Widevine CDM from', source);
    try {
      fs.cpSync(source, profileCdm, {recursive: true});
    } catch (error) {
      log.warn('Failed to copy the Widevine CDM:', error);
    }
  } else {
    await downloadOperaWidevineCdm(profile, args, log);
  }

  spec['goog:chromeOptions'].args = args.concat(['--user-data-dir=' + profile]);

  const cleanup = () => {
    // Cache the CDM this session ended with, which Opera may have downloaded
    // or updated during the session.  Copy it next to the cache first, so
    // the cache is never left half-written.
    if (hasWidevineCdm(profileCdm)) {
      const staging = OPERA_WIDEVINE_CACHE + '.tmp';
      try {
        fs.rmSync(staging, {recursive: true, force: true});
        fs.cpSync(profileCdm, staging, {recursive: true});
        fs.rmSync(OPERA_WIDEVINE_CACHE, {recursive: true, force: true});
        fs.renameSync(staging, OPERA_WIDEVINE_CACHE);
      } catch (error) {
        log.warn('Failed to cache the Widevine CDM:', error);
      }
    }
    fs.rmSync(profile, {recursive: true, force: true});
  };

  return {spec, cleanup};
}

const LocalWebDriverOpera = generateSubclass(
    'Opera', 'Opera',
    'operadriver',
    getOperaDriverArgs,
    operaOptions);
LocalWebDriverOpera.prepareSession = prepareOperaSession;

const LocalWebDriverOperaHeadless = generateSubclass(
    'Opera', 'OperaHeadless',
    'operadriver',
    getOperaDriverArgs,
    mergeOptions(operaOptions, {
      'goog:chromeOptions': {
        args: [
          '--headless',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
        ],
      },
    }));
LocalWebDriverOperaHeadless.prepareSession = prepareOperaSession;

const LocalWebDriverSafari = generateSafariDriver('Safari');

const LocalWebDriverSafariIOS = generateSafariDriver('SafariIOS', 'iPhone');
const LocalWebDriverSafariIOSSim =
    generateSafariDriver('SafariIOSSim', 'iPhone', true);
const LocalWebDriverSafariIPadOS =
    generateSafariDriver('SafariIPadOS', 'iPad');
const LocalWebDriverSafariIPadOSSim =
    generateSafariDriver('SafariIPadOSSim', 'iPad', true);

const LocalWebDriverSafariTP = generateSubclass(
    'Safari Technology Preview', 'Safari Technology Preview',
    '/Applications/Safari Technology Preview.app/Contents/MacOS/safaridriver',
    (port) => ['-p', port]);

module.exports = {
  'launcher:Chrome': ['type', LocalWebDriverChrome],
  'launcher:ChromeHeadless': ['type', LocalWebDriverChromeHeadless],
  'launcher:ChromeAndroid': ['type', LocalWebDriverChromeAndroid],
  'launcher:Edge': ['type', LocalWebDriverEdge],
  'launcher:EdgeHeadless': ['type', LocalWebDriverEdgeHeadless],
  'launcher:Firefox': ['type', LocalWebDriverFirefox],
  'launcher:FirefoxHeadless': ['type', LocalWebDriverFirefoxHeadless],
  'launcher:Opera': ['type', LocalWebDriverOpera],
  'launcher:OperaHeadless': ['type', LocalWebDriverOperaHeadless],
};

// Safari is only supported on Mac.
if (os.platform() == 'darwin') {
  module.exports['launcher:Safari'] = ['type', LocalWebDriverSafari];
  module.exports['launcher:SafariIOS'] = ['type', LocalWebDriverSafariIOS];
  module.exports['launcher:SafariIOSSim'] =
      ['type', LocalWebDriverSafariIOSSim];
  module.exports['launcher:SafariIPadOS'] =
      ['type', LocalWebDriverSafariIPadOS];
  module.exports['launcher:SafariIPadOSSim'] =
      ['type', LocalWebDriverSafariIPadOSSim];
  module.exports['launcher:SafariTP'] = ['type', LocalWebDriverSafariTP];
}
