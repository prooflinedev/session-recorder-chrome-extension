/** Linear's prefilled new-issue page; Linear asks which team when the user has several. */
const LINEAR_NEW_ISSUE = 'https://linear.app/new';

/** Keep encoded URLs small; the clipboard carries longer reviewed summaries. */
export function linearIssueLink(
  title: string,
  description: string,
): { url: string; needsPaste: boolean } {
  const issueTitle = title.trim().slice(0, 255);
  const url = `${LINEAR_NEW_ISSUE}?${new URLSearchParams({ title: issueTitle, description })}`;
  return url.length <= 7500
    ? { url, needsPaste: false }
    : {
        url: `${LINEAR_NEW_ISSUE}?${new URLSearchParams({ title: issueTitle })}`,
        needsPaste: true,
      };
}
