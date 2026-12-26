// Lets a printed PoC code's embedded URL (.../poc-sqr/<id>) resolve to a real, working page when a
// native camera/QR app opens it directly, instead of a dead placeholder domain. The id itself isn't
// used here -- it's only in the URL so the marker "goes somewhere real" -- the page just renders the
// same generate-or-scan flow as /poc-sqr; the in-page scanner reads whichever code is actually in frame.
import PocSqrPage from "../page";

export default function PocSqrByIdPage() {
  return <PocSqrPage />;
}
