import { startTestSite } from './index';

const port = Number(process.env.FOLIO_TESTSITE_PORT ?? 4100);
const site = await startTestSite(port);
console.log(`Folio test site running at ${site.origin}/`);
