import * as SecureStore from "expo-secure-store";
import { launchTimings } from "../startup";
import type { EndedSignIn, SignInStore, StoredSignIn } from "../server/account";

// The phone's sign-in, in the keychain: readable only while the phone is unlocked, and never copied to a backup or
// another device. One item holds the server's origin with the token, so neither is ever saved without the other.
const KEY = "dohc.signIn";
// The server, account and home of a sign-in the server ended. It holds no token.
const ENDED_KEY = "dohc.endedSignIn";
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function fields(value: string): Readonly<Record<string, unknown>> {
  try {
    return (JSON.parse(value) as Record<string, unknown> | null) ?? {};
  } catch {
    return {};
  }
}

function parse(value: string): StoredSignIn | null {
  const { origin, token, userId, email } = fields(value);
  return typeof origin === "string" &&
    typeof token === "string" &&
    typeof userId === "string" &&
    typeof email === "string"
    ? { origin, token, userId, email }
    : null;
}

function parseEnded(value: string): EndedSignIn | null {
  const { origin, userId, home } = fields(value);
  return typeof origin === "string" && typeof userId === "string"
    ? { origin, userId, home: typeof home === "string" ? home : null }
    : null;
}

export const secureSignInStore: SignInStore = {
  async load() {
    const value = await SecureStore.getItemAsync(KEY, OPTIONS);
    launchTimings?.mark("keychain");
    return value === null ? null : parse(value);
  },
  save: (signIn) => SecureStore.setItemAsync(KEY, JSON.stringify(signIn), OPTIONS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTIONS),
  async loadEnded() {
    const value = await SecureStore.getItemAsync(ENDED_KEY, OPTIONS);
    return value === null ? null : parseEnded(value);
  },
  saveEnded: (ended) =>
    ended
      ? SecureStore.setItemAsync(ENDED_KEY, JSON.stringify(ended), OPTIONS)
      : SecureStore.deleteItemAsync(ENDED_KEY, OPTIONS),
};
