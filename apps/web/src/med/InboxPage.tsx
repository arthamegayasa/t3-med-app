/** T3 Med: notes an agent filed without knowing whose they are. */
import { needsYouAtom, useMedQuery } from "./medData";
import { MedDocumentIntake } from "./MedDocumentIntake";
import { MedInboxReview } from "./MedInboxReview";
import { MedPage } from "./MedPage";

export function InboxPage() {
  const query = useMedQuery(needsYouAtom);
  return (
    <MedPage.Root title="Inbox">
      <MedDocumentIntake current={query.isSuccess && !query.isPending} />
      <MedPage.Query query={query}>
        {({ inbox }) => (
          <MedInboxReview inbox={inbox} current={query.isSuccess && !query.isPending} />
        )}
      </MedPage.Query>
    </MedPage.Root>
  );
}
