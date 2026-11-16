import { notFound } from "next/navigation";
import { AztecDecoder } from "./AztecDecoder";

// Engineering decoder (upload, BER table, session export). Not part of the product: it only exists with ?debug.
export default async function DecodePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  if (!("debug" in params)) notFound();
  return <AztecDecoder />;
}
