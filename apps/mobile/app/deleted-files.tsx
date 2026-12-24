import { DeletedFiles } from "../src/home/DeletedFiles";
import { signedInOnly } from "../src/sampleOnly";

// Pages deleted from the open workspace, from All work.
export default signedInOnly(DeletedFiles);
