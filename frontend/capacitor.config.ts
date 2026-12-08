import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.berndgansbacher.pharmatrack',
  appName: 'DrugRadar',
  webDir: 'dist',
  ios: {
    // openFDA is served over HTTPS; no localhost backend is required.
    // 'never' (8.12.2026, was 'always'): the page draws edge to edge and makes
    // room for the status bar / home indicator itself (header and footer pad by
    // env(safe-area-inset-*), viewport-fit=cover). With 'always' iOS reserved
    // the status-bar height a second time: every scroll to the top in code
    // (closing the first-start notice, switching tabs) left a 59 pt empty strip
    // above the header.
    contentInset: 'never',
  },
};

export default config;
