import { useMemo, useState } from "react"
import { Chip } from "~/components/FeedChipBar"
import { RelatedVideosProvider, useRelatedVideosContext } from "./RelatedVideosContext"
import VideoCard from "~/routes/Home/components/VideoCard"
import type { FileType } from "~/lib/types"
import { SignInToSeeMore } from "~/components/SignInWall"
import RelatedVideosSkeleton, { RelatedVideosLoadingAnnouncement } from "./RelatedVideosSkeleton"
import { cn, getThumbnailUrl, displayMediaTitle } from "~/lib/utils"
import { BASE_URL } from "~/lib/URLS"
import ParseFilenameInsert from "~/lib/utils/ShowFileName"
import { groupReelShelves } from "~/lib/feed/groupConsecutiveReelClusters"
import { Carousel, CarouselItem } from "~/components/Carousel/Carousel"

interface RelatedVideosProps {
  videos: FileType[]
  currentVideoId: string
  currentVideoDbId?: string
  ownerId?: string
  currentUserId?: string
  currentFileType?: string
  userActions?: { likedFileIds: Set<string>; dislikedFileIds: Set<string> }
}

/** Chips that split what is already loaded. One that would hide nothing, or everything, is left out. */
function railFilters(videos: FileType[], ownerId?: string) {
  const ownerName = videos.find((v) => ownerId && v.owner_id === ownerId)?.owner?.username
  return [
    ...(ownerName ? [{ id: "owner", label: `From ${ownerName}`, test: (v: FileType) => v.owner_id === ownerId }] : []),
    { id: "music", label: "Music", test: (v: FileType) => Boolean(v.is_music) },
    { id: "videos", label: "Videos", test: (v: FileType) => !v.is_reel },
    { id: "reels", label: "Reels", test: (v: FileType) => Boolean(v.is_reel) },
  ].filter(({ test }) => videos.some(test) && !videos.every(test))
}

const RelatedVideosContent = ({ currentUserId, ownerId }: { currentUserId?: string; ownerId?: string }) => {
  const {
    displayVideos,
    isLoading,
    hasMore,
    observerRef,
    userActions,
    loadMore,
  } = useRelatedVideosContext()

  const [filterId, setFilterId] = useState<string | null>(null)
  const filters = useMemo(() => railFilters(displayVideos, ownerId), [displayVideos, ownerId])
  const filter = filters.find((f) => f.id === filterId)
  const relatedToShow = filter ? displayVideos.filter(filter.test) : displayVideos

  const relatedGridClass =
    "grid min-w-0 grid-cols-1 gap-x-4 gap-y-3.5 @min-[480px]/related-videos:grid-cols-2 @min-[900px]/related-videos:grid-cols-3"

  const renderVideoCard = (video: FileType, index: number) => (
    <VideoCard
      related
      hideActions={{completely: false, halfway: true}}
      key={video.unique_id}
      data={video}
      index={index}
      currentUserId={currentUserId}
      userActions={userActions}
      layout={`horizontal`}
    />
  )

  const renderReel = (file: FileType, index: number) => (
    <VideoCard
      data={file}
      layout="reelStrip"
      related
      index={index}
      currentUserId={currentUserId}
      userActions={userActions}
      hideActions={{ completely: false, halfway: true }}
    />
  )

  const renderReelGrid = (videos: FileType[]) => (
    <div className="grid grid-cols-2 gap-x-2 gap-y-4 @min-[340px]/related-videos:grid-cols-3 @min-[640px]/related-videos:grid-cols-5">
      {videos.map((file, index) => (
        <div key={file.unique_id} className="min-w-0">
          {renderReel(file, index)}
        </div>
      ))}
    </div>
  )

  const renderGroupedVideos = (videos: FileType[], keyPrefix: string) => {
    const groups = groupReelShelves(videos)
    let indexCounter = 0
    return (
      <div className={relatedGridClass}>
        {groups.map((group) => {
          if (group.kind === "single") {
            const file = group.file
            const index = indexCounter++
            return renderVideoCard(file, index)
          }

          return (
            <div
              key={`${keyPrefix}-reel-${group.files[0].id}`}
              // overflow stays visible here, the carousel clips itself
              className="col-span-full w-full min-w-0 max-w-full overflow-visible"
            >
              <Carousel label="Reels" itemWidth={150} gapClassName="gap-2">
                {group.files.map((file, keyIndex) => {
                  const index = indexCounter++
                  return (
                    <CarouselItem key={file.id || file.unique_id || keyIndex}>
                      {renderReel(file, index)}
                    </CarouselItem>
                  )
                })}
              </Carousel>
            </div>
          )
        })}
      </div>
    )
  }

  // An empty rail is only genuinely empty once the API has said so. hasMore
  // starts true and only flips false when a fetch returns no next cursor.
  // Signed-out viewers never mount the sentinel, so they can't be "awaiting"
  // anything: for them empty means empty.
  const awaitingFirstPage =
    relatedToShow.length === 0 && hasMore && Boolean(currentUserId)

  const inner = (
    <div className="@container/related-videos min-w-0 space-y-3 sm:space-y-4">
{/* No sidebar queue panel: the drag-to-reorder "Play queue" was removed
          (YouTube has no such feature), and Mix is deferred (docs/Mix.md). The
          sidebar is related videos only. */}

      {filters.length > 0 && (
        <div role="group" aria-label="Filter related videos" className="no-scrollbar flex gap-2 overflow-x-auto">
          <Chip active={!filter} onClick={() => setFilterId(null)}>
            All
          </Chip>
          {filters.map((f) => (
            <Chip key={f.id} active={f.id === filter?.id} onClick={() => setFilterId(f.id)}>
              {f.label}
            </Chip>
          ))}
        </div>
      )}

      <div className="space-y-4">
        {/* Empty is only EMPTY once the API has said so. hasMore starts true and
            flips to false when a fetch comes back with no next cursor, so an
            empty list with hasMore still set just means the first page hasn't
            landed. Showing "no related videos" there was wrong twice over: it
            claimed a result nobody had, and the observer sentinel below lives
            in the other branch, so it never mounted and loadMore could never
            fire. The rail stayed empty forever. */}
        {awaitingFirstPage ? (
          <>
            <RelatedVideosLoadingAnnouncement />
            <RelatedVideosSkeleton />
            {/* Sentinel has to be inside this branch too, otherwise the very
                case that needs a fetch is the one that can't trigger one. */}
            <div ref={observerRef} className="h-10" />
          </>
        ) : relatedToShow.length === 0 ? (
          <div className="flex items-center justify-center p-8">
            <div className="text-center">
              <p className="text-sm text-muted-foreground">No related videos available</p>
            </div>
          </div>
        ) : (
          <>
            {filter?.id === "reels" ? renderReelGrid(relatedToShow) : renderGroupedVideos(relatedToShow, "upnext")}
            {hasMore && (
              currentUserId && filter ? (
                // A filtered list can stay short, and the scroll sentinel would then fetch page after page.
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  disabled={isLoading}
                  className="h-9 w-full rounded-full bg-secondary text-sm font-medium text-secondary-foreground transition-colors hover:bg-accent disabled:opacity-60"
                >
                  {isLoading ? "Loading more..." : "Show more"}
                </button>
              ) : currentUserId ? (
                <div ref={observerRef} className="h-10 flex items-center justify-center">
                  {isLoading && (
                    <div className="flex items-center space-x-2">
                      <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin"></div>
                      <span className="text-sm text-muted-foreground">Loading more...</span>
                    </div>
                  )}
                </div>
              ) : (
                <SignInToSeeMore />
              )
            )}
          </>
        )}
      </div>
    </div>
  )

  return inner
}

const RelatedVideos = ({
  videos,
  currentVideoId,
  currentVideoDbId,
  ownerId,
  currentUserId,
  currentFileType,
  userActions: initialUserActions
}: RelatedVideosProps) => {
  return (
    <RelatedVideosProvider
      currentVideoId={currentVideoId}
      currentVideoDbId={currentVideoDbId}
      ownerId={ownerId}
      initialVideos={videos}
      initialUserActions={initialUserActions}
    >
      <RelatedVideosContent currentUserId={currentUserId} ownerId={ownerId} />
    </RelatedVideosProvider>
  )
}

export default RelatedVideos
