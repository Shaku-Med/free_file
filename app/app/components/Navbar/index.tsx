import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link, useLocation } from "react-router";
import { ArrowLeft, Home, Plus, Search, SlidersHorizontal, Volume2, VolumeX } from "lucide-react";
import Logo from "./Logo/Logo";
import { useFileContext } from "~/lib/Context/Context";
import { SidebarTrigger, useSidebar } from "../ui/sidebar";
import { UserProfileDropdown } from "~/components/UserProfileDropdown";
import { NavbarSearchBar } from "~/components/SearchDropdown/NavbarSearchBar";
import { useNavInlineSearch, useBodyContentWidth } from "~/lib/Context/BodyContentWidthContext";
import { useStandalone } from "~/lib/hooks/useStandalone";
import { useWindapp, isWindappMac } from "~/lib/hooks/useWindapp";
import type { ScrollState } from "./components/BodyComponent";
import { NotificationsDropdown } from "./NotificationsDropdown";
import { WindappWindowControls } from "./WindappWindowControls";
import { WindappNavButtons } from "./WindappNavButtons";
import { DesktopUpdateHeaderButton } from "~/components/DesktopUpdateCta";
import { cn } from "~/lib/utils";
import { isReelRoute } from "~/lib/reelRoute";
import { isSingleSegmentWatchPath } from "~/lib/Context/MiniPlayerContext";
import { useTabBarStyle } from "~/lib/hooks/useTabBarStyle";
import { onOpenHeaderSearch } from "~/lib/headerSearch";
import { sendReelCommand, setReelFeedMode, useReelFeedMode, useReelMuted, type ReelFeedMode } from "~/lib/reel/reelChrome";

interface NavbarProps {
  hasScrolled?: ScrollState;
}

const iconBtn =
  "inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-foreground/90 transition-colors hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]";

const iconBtnReel =
  "text-white/95 hover:bg-white/12 focus-visible:ring-white/40";

/** Bar buttons grouped inside one iOS 26 glass capsule. */
const glassBtn =
  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-foreground transition-colors active:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The app's reel header icons: bare and white, with a shadow so they read on any picture. */
const reelHeaderIcon =
  "inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white drop-shadow-[0_1px_4px_rgba(0,0,0,0.55)] transition active:scale-95 active:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40";

const REEL_FEEDS: { id: ReelFeedMode; label: string }[] = [
  { id: "reels", label: "Reels" },
  { id: "following", label: "Following" },
];

/** Reels and Following as big titles in the middle of the bar, like the app's Reels tab. */
function ReelFeedTabs() {
  const mode = useReelFeedMode();
  return (
    <div role="tablist" aria-label="Reel feeds" className="pointer-events-auto flex items-center gap-[18px]">
      {REEL_FEEDS.map((feed) => {
        const on = feed.id === mode;
        return (
          <button
            key={feed.id}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => setReelFeedMode(feed.id)}
            className={cn(
              "text-[22px] font-extrabold tracking-[-0.3px] [text-shadow:0_1px_8px_rgba(0,0,0,0.45)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 rounded-md",
              on ? "text-white" : "text-white/55 hover:text-white/80",
            )}
          >
            {feed.label}
          </button>
        );
      })}
    </div>
  );
}

function getProfileUsernameFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/profile\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export default function Navbar({ hasScrolled = { state: false, opacityLevel: 0 } }: NavbarProps) {
  const { userId, setIsModalOpen } = useFileContext();
  const { isMobile, state } = useSidebar();
  // When the rail is expanded the content area becomes a card surface, so the
  // bar matches it (bg-card); otherwise it sits on the plain background.
  const expandedDesktop = !isMobile && state === "expanded";
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const location = useLocation();
  const inlineSearch = useNavInlineSearch();
  const { bodyContentWidthPx } = useBodyContentWidth();
  const showMemoriesLabel = bodyContentWidthPx >= 420;
  const onReelRoute = isReelRoute(location.pathname);
  const isStandalone = useStandalone();
  const isWindapp = useWindapp();
  const isMac = isWindappMac();
  const tabBarStyle = useTabBarStyle();
  // Phones draw the app's header: brand on the left, new post and the bell on
  // the right, and Search lives in the tab bar instead of here.
  const appStyle = isMobile && tabBarStyle !== "default" ? tabBarStyle : null;
  const profileUsername = useMemo(
    () => getProfileUsernameFromPath(location.pathname),
    [location.pathname],
  );

  // On reels we never use the inline (desktop) search bar — it would cover the video.
  // Force the icon → expand flow at every screen size there.
  // The Ask page has its own box, and two side by side would compete.
  const onAskPage = location.pathname === "/ask";
  const effectiveInlineSearch = inlineSearch && !onReelRoute && !onAskPage;

  const searchExpanded = mobileSearchOpen && !effectiveInlineSearch;
  // Search stays available on reels too (just over the video).
  const showSearchBar = effectiveInlineSearch || mobileSearchOpen;
  // Reel keeps a transparent bar, but give a backdrop while the search is expanded
  // so the field stays readable against the video.
  // On a phone's watch page the video pins right under the bar. The bar stays
  // see-through there, only lightly tinted and blurred, so ambient mode and the
  // stage lights glow up behind it, under the status bar too in the installed app.
  const glassOverPlayer = isMobile && isSingleSegmentWatchPath(location.pathname) && !searchExpanded;
  const barOpacity = searchExpanded || glassOverPlayer ? 1 : onReelRoute ? 0 : hasScrolled.opacityLevel;
  // At opacity 0 a backdrop blur still costs a full pass every frame, so hide it outright.
  const barStyle: CSSProperties = { opacity: barOpacity, visibility: barOpacity === 0 ? "hidden" : undefined };
  const appReelHeader = Boolean(appStyle) && onReelRoute && !searchExpanded;
  const reelMuted = useReelMuted();

  useEffect(() => {
    setMobileSearchOpen(false);
  }, [location.pathname]);

  useEffect(() => onOpenHeaderSearch(() => setMobileSearchOpen(true)), []);

  useEffect(() => {
    if (effectiveInlineSearch) {
      setMobileSearchOpen(false);
    }
  }, [effectiveInlineSearch]);

  useEffect(() => {
    if (!userId) {
      setUnreadCount(0);
      return;
    }
    let cancelled = false;
    fetch("/api/notifications?count=1", { credentials: "include" })
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled && d.success && typeof d.unreadCount === "number") setUnreadCount(d.unreadCount);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [userId, location.pathname]);

  // Publish the bar height so whatever sits under it (the sticky watch player,
  // the reel deck's chrome) lines up with its real bottom edge. Watched rather
  // than read on render: in the installed iOS app the status bar padding can
  // settle after load or change on resume, with no render to re-measure it, and
  // a stale height left a gap above the sticky player. Border box, so a change
  // to that padding alone still counts, and unrounded, since the status bar
  // inset can be fractional and a rounded height leaves a hairline of page
  // showing. Dropped on unmount so stale offsets don't linger on routes that
  // render no navbar.
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const root = document.documentElement;
    const publish = () => root.style.setProperty("--app-top-nav-h", `${el.getBoundingClientRect().height}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(el, { box: "border-box" });
    return () => {
      observer.disconnect();
      root.style.removeProperty("--app-top-nav-h");
    };
  }, []);

  const onTitlebarDoubleClick = () => {
    if (!isWindapp) return;
    void window.memoriesWindapp?.maximize?.();
  };

  return (
    <header
      data-app-chrome=""
      ref={headerRef}
      className={cn(
        "sticky top-0 z-[var(--z-app-chrome)] w-full shrink-0",
        isStandalone && "pt-[env(safe-area-inset-top)]",
        // Whole bar is the Electron drag region; interactive kids are no-drag via CSS.
        isWindapp && "windapp-drag",
      )}
      aria-label="Main"
      onDoubleClick={onTitlebarDoubleClick}
    >
      {appReelHeader ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-[calc(100%+1.5rem)] bg-gradient-to-b from-black/40 to-transparent"
        />
      ) : null}
      {appStyle === "ios-glass" && !searchExpanded && !glassOverPlayer ? (
        <div
          aria-hidden
          className="header-scroll-edge pointer-events-none absolute inset-x-0 top-0 h-[calc(100%+1.25rem)]"
          style={barStyle}
        />
      ) : (
        <div
          aria-hidden
          className={cn(
            "app-nav-edge pointer-events-none absolute inset-0 border-b border-border/40 backdrop-blur-md",
            expandedDesktop
              ? "bg-card/90 supports-[backdrop-filter]:bg-card/75"
              : "bg-background/90 supports-[backdrop-filter]:bg-background/75",
            glassOverPlayer &&
              "border-transparent bg-background/60 backdrop-blur-sm supports-[backdrop-filter]:bg-background/30",
          )}
          style={barStyle}
        />
      )}
      <div
        className={cn(
          "relative z-10 mx-auto flex h-14 min-w-0 items-center gap-1 px-2 sm:px-4",
          // When the Mac traffic lights sit over the navbar (no desktop rail).
          isWindapp && isMac && isMobile && "pl-[72px]",
        )}
      >
        {searchExpanded ? (
          <button
            type="button"
            className={iconBtn}
            aria-label="Close search"
            onClick={() => setMobileSearchOpen(false)}
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
        ) : (
          <div className="flex min-w-0 shrink-0 items-center gap-1">
            {appStyle ? null : (
              <SidebarTrigger className={cn(iconBtn, onReelRoute && iconBtnReel, "[&_svg]:size-5")} />
            )}
            {appReelHeader ? (
              <button type="button" onClick={() => setIsModalOpen(true)} aria-label="New post" className={cn(reelHeaderIcon, "ml-1")}>
                <Plus className="h-[26px] w-[26px]" strokeWidth={2.2} />
              </button>
            ) : null}
            {/* Windapp: browser-style back / forward / refresh */}
            {isWindapp ? <WindappNavButtons /> : null}
            {/* Desktop: quick Home next to the sidebar toggle (logo lives in the sidebar). */}
            {!isMobile && (
              <Link
                to="/"
                id="home_button"
                aria-label="Home"
                className={cn(iconBtn, onReelRoute && iconBtnReel)}
              >
                <Home className="h-5 w-5" />
              </Link>
            )}
            {/* Logo lives in the sidebar on desktop; topbar carries it only on mobile (sheet nav). */}
            {isMobile && !onReelRoute ? (
              profileUsername ? (
                <Link
                  to={`/profile/${encodeURIComponent(profileUsername)}`}
                  className="group flex min-w-0 max-w-[min(52vw,11rem)] items-center rounded-lg px-1 py-1 hover:bg-muted/60 sm:max-w-[min(40vw,14rem)]"
                  aria-label={`${profileUsername}'s profile`}
                >
                  <span className="truncate text-base font-bold tracking-tight text-foreground sm:text-lg">
                    {profileUsername}
                  </span>
                </Link>
              ) : (
                <Link
                  to="/"
                  id="home_button"
                  className="group flex min-w-0 items-center gap-2 rounded-lg px-1 py-1 hover:bg-muted/60"
                >
                  <Logo bare className="size-8 text-primary" />
                  <span
                    className={cn(
                      "truncate text-base font-bold tracking-tight text-foreground sm:text-lg",
                      appStyle && "text-[19px] sm:text-[19px]",
                      !showMemoriesLabel && !appStyle && "sr-only",
                    )}
                  >
                    Memories
                  </span>
                </Link>
              )
            ) : null}
          </div>
        )}

        {/*
          Drag gutter: empty flex space inherits .windapp-drag from the header.
          Do NOT put windapp-no-drag on this flex-1 wrapper — that was killing window drag.
          Search field itself is no-drag via CSS (input/button rules).
        */}
        {appReelHeader ? (
          <div className="pointer-events-none absolute inset-x-0 top-0 flex h-14 items-center justify-center">
            <ReelFeedTabs />
          </div>
        ) : null}

        {showSearchBar ? (
          // Centred and capped at YouTube's 732px whether it sits in the bar or
          // was opened from the icon, so it never stretches across a wide screen.
          <div className="flex min-w-0 flex-1 justify-center px-1 lg:px-6">
            <div className="windapp-no-drag w-full max-w-[732px]">
              <NavbarSearchBar
                className="w-full"
                autoFocus={searchExpanded}
                onClose={() => setMobileSearchOpen(false)}
              />
            </div>
          </div>
        ) : (
          <div className="min-w-0 flex-1 self-stretch" aria-hidden />
        )}

        {!searchExpanded && appStyle ? (
          <div className="ml-auto flex shrink-0 items-center">
            {onReelRoute ? (
              <div className="mr-1 flex items-center">
                <button
                  type="button"
                  onClick={() => sendReelCommand("mute")}
                  aria-label={reelMuted ? "Unmute" : "Mute"}
                  aria-pressed={reelMuted}
                  className={reelHeaderIcon}
                >
                  {reelMuted ? <VolumeX className="h-6 w-6" strokeWidth={2} /> : <Volume2 className="h-6 w-6" strokeWidth={2} />}
                </button>
                {userId ? (
                  <button type="button" onClick={() => sendReelCommand("settings")} aria-label="Playback settings" className={reelHeaderIcon}>
                    <SlidersHorizontal className="h-6 w-6" strokeWidth={2} />
                  </button>
                ) : null}
              </div>
            ) : (
              <div
                className={cn(
                  "flex items-center gap-0.5",
                  appStyle === "ios-glass" && "tabbar-glass h-11 rounded-full px-1",
                )}
              >
                <button
                  type="button"
                  onClick={() => setIsModalOpen(true)}
                  aria-label="New post"
                  className={cn(appStyle === "ios-glass" ? glassBtn : iconBtn, "[&>svg]:size-[22px]")}
                >
                  <Plus strokeWidth={2} />
                </button>
                {userId ? (
                  <NotificationsDropdown
                    userId={userId}
                    unreadCount={unreadCount}
                    setUnreadCount={setUnreadCount}
                    iconBtn={cn(appStyle === "ios-glass" ? glassBtn : iconBtn, "[&>svg]:size-[22px]")}
                  />
                ) : null}
              </div>
            )}
          </div>
        ) : !searchExpanded ? (
          <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
            {/* Search  available everywhere, including reels (white icon on the video). */}
            {!effectiveInlineSearch && !mobileSearchOpen && !onAskPage ? (
              <button
                type="button"
                onClick={() => setMobileSearchOpen(true)}
                className={cn(iconBtn, onReelRoute && iconBtnReel)}
                aria-label="Search"
              >
                <Search className="h-5 w-5" strokeWidth={2} />
              </button>
            ) : null}

            {/* Create  topbar is the single home on desktop; mobile uses the tab bar. */}
            {!onReelRoute && !isMobile ? (
              <button
                type="button"
                onClick={() => setIsModalOpen(true)}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-secondary px-3.5 text-sm font-medium text-secondary-foreground transition-colors hover:bg-secondary/80"
                aria-label="Create"
              >
                <Plus className="h-4 w-4" strokeWidth={2.2} />
                <span>Create</span>
              </button>
            ) : null}

            {userId ? (
              <NotificationsDropdown
                userId={userId}
                unreadCount={unreadCount}
                setUnreadCount={setUnreadCount}
                iconBtn={iconBtn}
              />
            ) : null}

            {isWindapp ? <DesktopUpdateHeaderButton /> : null}

            {/* Profile / Sign in  desktop only; mobile uses the tab bar. */}
            {!isMobile ? <UserProfileDropdown variant="topbar" /> : null}

            {/* Windapp: min / max / close live in this same header row. */}
            <WindappWindowControls />
          </div>
        ) : isWindapp ? (
          <WindappWindowControls />
        ) : null}
      </div>
    </header>
  );
}
