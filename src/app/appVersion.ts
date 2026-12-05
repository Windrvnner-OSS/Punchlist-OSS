/** The app's version, written in by the build (`__APP_VERSION__`); empty where nothing defined it, as in a test run. */
declare const __APP_VERSION__: string | undefined;

export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';
