import { AppRunScreen } from "../src/apps/AppRunner";
import { signedInOnly } from "../src/sampleOnly";

// The running app, from its review. A link here opens nothing: the app comes only from the runner in memory.
export default signedInOnly(AppRunScreen);
