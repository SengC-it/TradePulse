import { handlePost } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { "Cache-Control": "no-store" } });
}

export function POST(request: Request): Promise<Response> {
  return handlePost(request);
}
