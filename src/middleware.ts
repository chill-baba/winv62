import { NextResponse, type NextRequest } from "next/server";

const LOCAL_ROUTES = [
  "/api/capture",
  "/api/health",
  "/api/proxy",
  "/_next",
];

function isLocalAppPath(pathname: string): boolean {
  if (pathname === "/") return true;
  return LOCAL_ROUTES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const referer = request.headers.get("referer") || "";

  if (
    !isLocalAppPath(pathname) &&
    (referer.includes("/api/proxy") ||
      pathname.startsWith("/api/") ||
      pathname.startsWith("/resources/") ||
      pathname.startsWith("/amp/") ||
      pathname.startsWith("/web/v2/") ||
      pathname.startsWith("/app/"))
  ) {
    const proxyUrl = new URL(`/api/proxy${pathname}${search}`, request.url);
    return NextResponse.rewrite(proxyUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
