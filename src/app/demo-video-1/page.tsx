// Standalone demo page: witomark.com/demo-video-1
// Plays the Witomark demo video (YouTube embed). To change the video, swap the
// ID below — it's the part after "v=" in a YouTube URL
// (e.g. youtube.com/watch?v=ABC123 → "ABC123").
const YOUTUBE_VIDEO_ID = "ScMzIvxBSi4"; // TODO: replace with the real Witomark demo video ID

export const metadata = {
  title: "Witomark — Demo",
  description: "Witomark demo video",
};

export default function DemoVideoOne() {
  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#000",
        padding: "16px",
      }}
    >
      <div style={{ width: "100%", maxWidth: "960px", aspectRatio: "16 / 9" }}>
        <iframe
          src={`https://www.youtube.com/embed/${YOUTUBE_VIDEO_ID}?rel=0&modestbranding=1`}
          title="Witomark Demo"
          width="100%"
          height="100%"
          style={{ border: 0, borderRadius: "12px", display: "block" }}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
        />
      </div>
    </div>
  );
}
