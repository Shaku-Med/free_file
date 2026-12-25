import { Link, useLocation } from "react-router";
import Logo from "~/components/Navbar/Logo/Logo";
import { SITE_NAME } from "~/lib/seo";

const FOOTER_VISIBLE_PREFIXES = [
  "/privacy",
  "/terms",
  "/dmca",
  "/community-guidelines",
  "/features",
  "/download",
  "/auth",
  "/api",
  "/saved",
  "/profile",
  "/subscriptions",
  "/settings",
  "/notifications",
  "/upload",
  "/brozystudio",
  "/tag/",
];

const FOOTER_VISIBLE_EXACT = new Set(["/"]);

function shouldHideFooter(pathname: string): boolean {
  if (pathname === "/search" || pathname.startsWith("/search/")) return true;
  if (pathname.startsWith("/reel")) return true;

  if (FOOTER_VISIBLE_EXACT.has(pathname)) return false;
  if (FOOTER_VISIBLE_PREFIXES.some((p) => pathname === p || pathname.startsWith(p))) {
    return false;
  }

  const segments = pathname.split("/").filter(Boolean);
  return segments.length === 1;
}

const LINKS = [
  { to: "/download", label: "Download" },
  { to: "/features/incoming", label: "Roadmap" },
  { to: "/community-guidelines", label: "Guidelines" },
  { to: "/privacy", label: "Privacy" },
  { to: "/terms", label: "Terms" },
  { to: "/dmca", label: "DMCA" },
];

const linkClass =
  "rounded-sm transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const Footer = () => {
  const { pathname } = useLocation();

  if (shouldHideFooter(pathname)) return null;

  return (
    // Sticky past the end keeps it at the bottom of pages shorter than the screen.
    <footer className="sticky top-full app_gutter pt-16">
      <div className="flex flex-col gap-5 border-t border-border/60 py-6 text-sm text-muted-foreground lg:flex-row-reverse lg:items-center lg:justify-between">
        <nav aria-label="Footer" className="flex flex-wrap gap-x-5 gap-y-3">
          {LINKS.map(({ to, label }) => (
            <Link key={to} to={to} className={linkClass}>
              {label}
            </Link>
          ))}
          <a href="mailto:abuse@memories.brozy.org" className={linkClass}>
            Report abuse
          </a>
        </nav>
        <p className="flex items-center gap-2">
          <Logo bare className="size-5 text-primary" />© {new Date().getFullYear()} {SITE_NAME}
        </p>
      </div>
    </footer>
  );
};

export default Footer;
