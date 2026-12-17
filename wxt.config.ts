import { defineConfig } from 'wxt';

// WXT auto-generates the MV3 manifest from this config + the entrypoints/ dir.
// See https://wxt.dev

const CHROME_PERMISSIONS = [
  'sidePanel',
  'tabs',
  'scripting',
  'storage',
  'unlimitedStorage',
  'debugger',
  'offscreen',
  'tabCapture',
  'downloads',
  'webNavigation',
  'alarms',
];
const CHROME_ONLY = new Set(['sidePanel', 'debugger', 'offscreen', 'tabCapture', 'downloads']);
// nativeMessaging: the recorder asks the macOS app to open Safari's settings
// for website access (Safari shows no prompt for it).
const SAFARI_PERMISSIONS = [...CHROME_PERMISSIONS.filter((p) => !CHROME_ONLY.has(p)), 'nativeMessaging'];

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  srcDir: '.',
  imports: false, // no auto-imports; we use explicit imports everywhere
  hooks: {
    // WXT adds `sidePanel` and `side_panel` for entrypoints/sidepanel on every
    // browser. Safari has no side panel: the same page opens in a window
    // (lib/platform openRecorderUI). Safari also rejects match_about_blank.
    'build:manifestGenerated': (wxt, manifest) => {
      if (wxt.config.browser !== 'safari') return;
      manifest.permissions = manifest.permissions?.filter((p) => p !== 'sidePanel');
      delete (manifest as { side_panel?: unknown }).side_panel;
      for (const cs of manifest.content_scripts ?? []) {
        delete (cs as { match_about_blank?: boolean }).match_about_blank;
      }
    },
  },
  manifest: ({ browser }) => ({
    name: 'Session Recorder by Proofline',
    description:
      browser === 'safari'
        ? // Safari limits the description to 112 characters.
          'Record bug reproduction steps with screenshots, console logs and network requests. Export or file an issue.'
        : 'Record steps to reproduce a bug with screenshots, console logs and network requests. Export to Markdown or file a GitHub issue.',
    // All permissions the extension needs across every phase. Each is justified
    // in DEVELOPMENT.md. Host permissions are broad because the recorder must work on
    // any SaaS app the user points it at. Safari has none of the Chrome-only ones
    // (see lib/platform and docs/safari.md).
    permissions: browser === 'safari' ? SAFARI_PERMISSIONS : CHROME_PERMISSIONS,
    host_permissions: ['<all_urls>'],
    ...(browser === 'safari'
      ? {
          // 18.0: main-world content scripts and AbortSignal.any.
          browser_specific_settings: { safari: { strict_min_version: '18.0' } },
        }
      : {
          side_panel: {
            default_path: 'sidepanel/index.html',
          },
        }),
    action: {
      default_title: 'Session Recorder by Proofline',
      default_icon: {
        '16': 'icon/16.png',
        '32': 'icon/32.png',
        '48': 'icon/48.png',
        '128': 'icon/128.png',
      },
    },
    commands: {
      'toggle-annotation': {
        suggested_key: { default: 'Alt+Shift+A' },
        description: 'Toggle annotation mode on the recorded tab',
      },
      'add-marker': {
        suggested_key: { default: 'Alt+Shift+M' },
        description: 'Drop a marker at the current moment',
      },
    },
  }),
});
