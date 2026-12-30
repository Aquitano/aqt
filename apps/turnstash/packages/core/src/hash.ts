export const sha256Hex = (input: string | Uint8Array): string => {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(input);
  return hasher.digest("hex");
};

/** Tells one plan account from another without saying whose it is. */
export const accountKeyOf = (accountId: string, ownerId: string): string =>
  sha256Hex(`${accountId}:${ownerId}`).slice(0, 16);
