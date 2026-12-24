import { PageVersions } from "../src/pages/PageVersions";
import { signedInOnly } from "../src/sampleOnly";

// A page's earlier versions, from its menu.
export default signedInOnly(PageVersions);
