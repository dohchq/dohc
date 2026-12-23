import * as SecureStore from "expo-secure-store";
import { launchTimings } from "../startup";
import { parseSignIn, type SignInStore } from "../server/account";

// The phone's sign-in, in the keychain: readable only while the phone is unlocked, and never copied to a backup or
// another device. One item holds the server's origin with the token, so neither is ever saved without the other. Once
// the server ends the session, the same item holds the server, account and home without the token.
const KEY = "dohc.signIn";
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export const secureSignInStore: SignInStore = {
  async load() {
    const value = await SecureStore.getItemAsync(KEY, OPTIONS);
    launchTimings?.mark("keychain");
    return value === null ? null : parseSignIn(value);
  },
  save: (signIn) => SecureStore.setItemAsync(KEY, JSON.stringify(signIn), OPTIONS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTIONS),
};
