import { RecordScreen } from "../src/collections/CollectionScreens";
import { signedInOnly } from "../src/sampleOnly";

// One record of the Collection on screen. Its fields open their editors.
export default signedInOnly(RecordScreen);
