import { PageVersion } from "../src/pages/PageVersion";
import { signedInOnly } from "../src/sampleOnly";

// One earlier version of a page, from the list of them.
export default signedInOnly(PageVersion);
