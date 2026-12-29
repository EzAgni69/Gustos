import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/** Open to everyone, signed in or not. The app store listings link here. */
const PUBLIC_PAGES = ['/privacy-policy'];

export function middleware(request: NextRequest) {
  if (PUBLIC_PAGES.includes(request.nextUrl.pathname)) return NextResponse.next();

  const token = request.cookies.get('gusto_token');
  const isAuthPage = request.nextUrl.pathname.startsWith('/login');

  if (!token && !isAuthPage) {
    const login = new URL('/login', request.url);
    const wanted = request.nextUrl.pathname + request.nextUrl.search;
    if (wanted !== '/') login.searchParams.set('next', wanted);
    return NextResponse.redirect(login);
  }

  if (token && isAuthPage) {
    return NextResponse.redirect(new URL('/', request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api (API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico, sitemap.xml, robots.txt (metadata files)
     * - static image and asset extensions (.png, .jpg, .svg, etc.)
     */
    '/((?!api|_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
