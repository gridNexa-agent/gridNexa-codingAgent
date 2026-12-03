import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

export function proxy(request: NextRequest) {
  const routerHost = process.env.VERCEL_URL;
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (process.env.__VERCEL_DEV_RUNNING === "1" && routerHost && forwardedHost !== routerHost) {
    const target = request.nextUrl.clone();
    target.protocol = "http:";
    target.host = routerHost;
    return NextResponse.redirect(target);
  }
  return NextResponse.next();
}

export const config = {
  // Workflow SDK's internal routes must bypass the proxy, otherwise local-world
  // queue delivery fails with "detached ArrayBuffer".
  matcher: ["/((?!_next/static|_next/image|favicon.ico|\\.well-known/workflow/).*)"],
};
