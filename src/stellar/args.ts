/** Small helpers for building contract call arguments. */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

export const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
export const i128 = (n: bigint | string | number): xdr.ScVal =>
  nativeToScVal(BigInt(n), { type: "i128" });
export const u64 = (n: bigint | string | number): xdr.ScVal =>
  nativeToScVal(BigInt(n), { type: "u64" });
export const sym = (s: string): xdr.ScVal => nativeToScVal(s, { type: "symbol" });
export const str = (s: string): xdr.ScVal => nativeToScVal(s, { type: "string" });
export const bool = (b: boolean): xdr.ScVal => xdr.ScVal.scvBool(b);
export const bytes32 = (hex: string): xdr.ScVal => {
  const buf = Buffer.from(hex, "hex");
  if (buf.length !== 32) throw new Error("expected 32 bytes of hex");
  return xdr.ScVal.scvBytes(buf);
};
