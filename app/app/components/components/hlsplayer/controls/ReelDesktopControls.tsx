import { Maximize, Minimize, Pause, Play } from '~/components/icons';
import { useReelFullscreen } from '~/lib/reel/reelFullscreen';
import { usePlayerContext } from '../PlayerContext';
import { formatTime } from './seek/functions/formatTime';
import PlaybackSpeed from './playback/PlaybackSpeed';
import SettingsMenu from './settings/SettingsMenu';
import SubtitleButton from './subtitles/SubtitleButton';
import VolumeControl from './volume/VolumeControl';

const BUTTON =
  'flex size-9 items-center justify-center rounded-full text-white transition-colors hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60';

/** The desktop reel page's row under the seek line: play and time on the left, the rest on the right. */
export default function ReelDesktopControls() {
  const { state, togglePlay, authPlaybackFeatures } = usePlayerContext();
  const fullscreen = useReelFullscreen();
  const FullscreenIcon = fullscreen?.active ? Minimize : Maximize;

  return (
    <div className="swiper-no-swiping flex items-center justify-between px-4 pb-3">
      <div className="flex items-center gap-2">
        <button type="button" onClick={togglePlay} aria-label={state.isPlaying ? 'Pause' : 'Play'} className={BUTTON}>
          {state.isPlaying ? (
            <Pause className="size-5 fill-current" aria-hidden />
          ) : (
            <Play className="size-5 fill-current" aria-hidden />
          )}
        </button>
        <span className="text-sm font-medium tabular-nums text-white">
          {formatTime(state.currentTime)} / {formatTime(state.duration)}
        </span>
      </div>
      <div className="flex items-center gap-1">
        <VolumeControl showSlider barPill />
        {/* Signed in only, as everywhere else in the player. */}
        {authPlaybackFeatures ? (
          <>
            <PlaybackSpeed />
            <SubtitleButton variant="desktopPill" />
          </>
        ) : null}
        {fullscreen ? (
          <button
            type="button"
            onClick={fullscreen.toggle}
            aria-label={fullscreen.active ? 'Exit full screen' : 'Full screen'}
            className={BUTTON}
          >
            <FullscreenIcon className="size-5" aria-hidden />
          </button>
        ) : null}
        {authPlaybackFeatures ? <SettingsMenu pillBarTrigger moreIcon /> : null}
      </div>
    </div>
  );
}
