import { startTestSite } from './index';

const port = Number(process.env.FOLIO_TESTSITE_PORT ?? 4100);
// FOLIO_TESTSITE_HOST=0.0.0.0 makes it reachable from an iPhone on the same network
const site = await startTestSite(port, process.env.FOLIO_TESTSITE_HOST ?? '127.0.0.1');
console.log(`Folio test site running at ${site.origin}/`);
console.log(`Source repository for the app: ${site.origin}/folio-sources/index.json`);
