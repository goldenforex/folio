import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  // Change appId to a reverse-DNS name you own before publishing (e.g. com.yourname.folio).
  appId: 'com.goldenforex.folio',
  appName: 'Folio',
  webDir: '../web/dist-ios',
  ios: {
    contentInset: 'never',
    backgroundColor: '#0e1014',
    scheme: 'Folio',
  },
  plugins: {
    // Folio calls the native HTTP plugin directly; window.fetch is left untouched.
    CapacitorHttp: { enabled: false },
    LocalNotifications: { iconColor: '#8ea2ff' },
  },
};

export default config;
