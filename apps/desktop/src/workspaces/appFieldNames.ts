import {
  AppBackendRuntimeError,
  isAppBackendRuntimeError,
  type JsonValue,
} from "@dohc/app-backend-runtime";
import type { AppDatasetBinding, DatasetDefinition } from "@dohc/security-contract/dataset";
import { nameAppDatasetCall } from "@dohc/security-contract/dataset-call";

/** Runs an app's call here with its fields translated both ways, as the Collection's host does. */
export async function runWithFieldNames<Answer extends { result: JsonValue }>(
  call: {
    definition: DatasetDefinition;
    binding: Pick<AppDatasetBinding, "createFields">;
    operationId: string;
    input: JsonValue;
    caller: Parameters<typeof nameAppDatasetCall>[4];
  },
  run: (input: JsonValue) => Promise<Answer>,
): Promise<Answer> {
  const named = nameAppDatasetCall(
    call.definition,
    call.binding,
    call.operationId,
    call.input,
    call.caller,
  );
  if ("refused" in named) throw new AppBackendRuntimeError(named.refused);
  try {
    const answer = await run(named.input);
    return { ...answer, result: named.result(answer.result) };
  } catch (error) {
    if (isAppBackendRuntimeError(error))
      throw new AppBackendRuntimeError(named.refusal(error.refusal));
    throw error;
  }
}
