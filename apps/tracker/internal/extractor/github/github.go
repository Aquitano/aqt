// Package github extracts repository roots, issues, pull requests and
// discussions from github.com pages.
package github

import (
	"cmp"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/andybalholm/cascadia"
	"golang.org/x/net/html"

	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/dom"
)

const (
	KindRepo       = "repo"
	KindIssue      = "issue"
	KindPull       = "pull"
	KindDiscussion = "discussion"
)

type Data struct {
	Kind      string    `json:"kind"`
	Owner     string    `json:"owner"`
	Repo      string    `json:"repo"`
	Number    int       `json:"number"`
	Title     string    `json:"title"`
	State     string    `json:"state"`
	Author    string    `json:"author"`
	Body      string    `json:"body"`
	Labels    []string  `json:"labels"`
	Category  string    `json:"category,omitempty"`
	Score     int       `json:"score,omitempty"`
	CreatedAt string    `json:"created_at"`
	Comments  []Comment `json:"comments"`
}

// Score, Answer and Replies are a discussion comment's upvotes, whether it
// was marked as the answer, and the replies threaded under it.
type Comment struct {
	Author    string    `json:"author"`
	Body      string    `json:"body"`
	CreatedAt string    `json:"created_at"`
	Score     int       `json:"score,omitempty"`
	Answer    bool      `json:"answer,omitempty"`
	Replies   []Comment `json:"replies,omitempty"`
}

var Extractor = extractor.Extractor{Extract: extract, Rule: extractor.Rule{
	Extractor: "github",
	Version:   5,
	Hosts:     []string{"github.com"},
	PathRegex: `^/[^/]+/[^/]+(/(issues|pull|discussions)/\d+)?/?$`,
	// GitHub's own two-segment pages look like owner/repo. Some are
	// secret: /settings/tokens shows a new token in the page.
	ExcludePathRegex: `^/(settings|login|logout|sessions|session|signup|join|password_reset|account|auth|notifications|issues|pulls|orgs|organizations|new|marketplace|sponsors|apps|codespaces|copilot|github-copilot|dashboard|explore|topics|trending|collections|search|stars|users|enterprises|features|security)(/|$)`,
	Recapture:        extractor.RecaptureAfterChange,
}}

func extract(doc *html.Node, pageURL *url.URL) (extractor.Record, error) {
	target, ok := parsePath(pageURL.Path)
	if !ok {
		return extractor.Record{}, extractor.ErrNoMatch
	}
	data := target
	switch target.Kind {
	case KindIssue:
		readIssue(&data, embeddedData(doc), doc)
	case KindPull:
		readPull(&data, embeddedData(doc), doc)
	case KindDiscussion:
		readDiscussion(&data, doc)
	default:
		readRepo(&data, embeddedData(doc), doc)
	}
	if data.Title == "" && (data.Kind != KindRepo || data.Body == "") {
		return extractor.Record{}, extractor.ErrNoMatch
	}
	// GitHub navigates in place and leaves the previous page's embedded data
	// in the DOM, so the data has to describe the page the URL names.
	if !strings.EqualFold(data.Owner, target.Owner) || !strings.EqualFold(data.Repo, target.Repo) || data.Number != target.Number {
		return extractor.Record{}, extractor.ErrStale
	}

	title := data.Owner + "/" + data.Repo
	path := "/" + title
	if data.Kind != KindRepo {
		title = fmt.Sprintf("%s#%d %s", title, data.Number, data.Title)
		path = fmt.Sprintf("%s/%s/%d", path, pathSegments[data.Kind], data.Number)
	}
	canonical := &url.URL{Scheme: pageURL.Scheme, Host: pageURL.Host, Path: path}
	search := []string{data.Title, data.Body, strings.Join(data.Labels, " "), data.Category}
	for _, c := range data.Comments {
		search = append(search, c.Body)
		for _, r := range c.Replies {
			search = append(search, r.Body)
		}
	}
	return extractor.Record{
		CanonicalURL: canonical.String(),
		Title:        title,
		SearchText:   strings.TrimSpace(strings.Join(search, "\n")),
		Data:         data,
	}, nil
}

var pathRe = regexp.MustCompile(`^/([^/]+)/([^/]+)(?:/(issues|pull|discussions)/(\d+))?/?$`)

var pathSegments = map[string]string{KindIssue: "issues", KindPull: "pull", KindDiscussion: "discussions"}

// parsePath is what the URL alone says about the page.
func parsePath(p string) (Data, bool) {
	m := pathRe.FindStringSubmatch(strings.TrimSuffix(p, "/"))
	if m == nil {
		return Data{}, false
	}
	d := Data{Kind: KindRepo, Owner: m[1], Repo: m[2], Labels: []string{}, Comments: []Comment{}}
	for kind, segment := range pathSegments {
		if segment == m[3] {
			d.Kind = kind
		}
	}
	if m[4] == "" {
		return d, true
	}
	n, err := strconv.Atoi(m[4])
	d.Number = n
	return d, err == nil
}

// embedded is the slice of GitHub's react-app.embeddedData payload this
// extractor reads: the issue GraphQL preload, the pull request route data
// and the repository sidebar.
type embedded struct {
	Payload struct {
		PreloadedQueries []struct {
			Result struct {
				Data struct {
					Repository struct {
						Issue *issueNode `json:"issue"`
					} `json:"repository"`
				} `json:"data"`
			} `json:"result"`
		} `json:"preloadedQueries"`
		PullRequestsLayoutRoute struct {
			PullRequest pullNode `json:"pullRequest"`
			Repository  struct {
				Name       string `json:"name"`
				OwnerLogin string `json:"ownerLogin"`
			} `json:"repository"`
		} `json:"pullRequestsLayoutRoute"`
		SidebarAbout *struct {
			Description string `json:"description"`
			OwnerLogin  string `json:"ownerLogin"`
			RepoName    string `json:"repoName"`
			Topics      []struct {
				Name string `json:"name"`
			} `json:"topics"`
		} `json:"sidebarAbout"`
	} `json:"payload"`
}

type issueNode struct {
	Number     int    `json:"number"`
	Title      string `json:"title"`
	Body       string `json:"body"`
	State      string `json:"state"`
	CreatedAt  string `json:"createdAt"`
	Author     login  `json:"author"`
	Repository struct {
		Name  string `json:"name"`
		Owner login  `json:"owner"`
	} `json:"repository"`
	Labels struct {
		Edges []struct {
			Node struct {
				Name string `json:"name"`
			} `json:"node"`
		} `json:"edges"`
	} `json:"labels"`
}

type pullNode struct {
	Number      int    `json:"number"`
	Title       string `json:"title"`
	State       string `json:"state"`
	CreatedTime string `json:"createdTime"`
	Author      login  `json:"author"`
}

type login struct {
	Login string `json:"login"`
}

var (
	embeddedScript = cascadia.MustCompile(`script[data-target="react-app.embeddedData"]`)
	issueTitle     = cascadia.MustCompile("[data-testid=issue-title]")
	issueAuthor    = cascadia.MustCompile("[data-testid=issue-body-header-author]")
	stateLabel     = cascadia.MustCompile("[data-component=StateLabel]")
	jsIssueTitle   = cascadia.MustCompile(".js-issue-title")
	markdownTitle  = cascadia.MustCompile(".markdown-title")
	author         = cascadia.MustCompile(".author")
	itemName       = cascadia.MustCompile("[itemprop=name]")
	itemAuthor     = cascadia.MustCompile("[itemprop=author]")
	readmeArticle  = cascadia.MustCompile("article.markdown-body")
	markdown       = cascadia.MustCompile(".markdown-body")
)

// embeddedData is empty on a page without the payload or with one of another
// shape; the readers then fall back to the rendered page.
func embeddedData(doc *html.Node) embedded {
	var e embedded
	script := embeddedScript.MatchFirst(doc)
	if script == nil || script.FirstChild == nil || json.Unmarshal([]byte(script.FirstChild.Data), &e) != nil {
		return embedded{}
	}
	return e
}

func (e embedded) issue() issueNode {
	for _, q := range e.Payload.PreloadedQueries {
		if issue := q.Result.Data.Repository.Issue; issue != nil {
			return *issue
		}
	}
	return issueNode{}
}

// identify names the repository and number the page's own state is about.
func (d *Data) identify(owner, repo string, number int) {
	if owner != "" {
		d.Owner, d.Repo = owner, repo
	}
	d.Number = cmp.Or(number, d.Number)
}

func readIssue(d *Data, emb embedded, doc *html.Node) {
	issue := emb.issue()
	d.identify(issue.Repository.Owner.Login, issue.Repository.Name, issue.Number)
	d.Title = cmp.Or(issue.Title, dom.Text(issueTitle.MatchFirst(doc)))
	d.Body = cmp.Or(issue.Body, markdownBody(doc))
	d.State = cmp.Or(normalizeState(issue.State), renderedState(doc))
	d.Author = cmp.Or(issue.Author.Login, dom.Text(issueAuthor.MatchFirst(doc)))
	d.CreatedAt = issue.CreatedAt
	for _, edge := range issue.Labels.Edges {
		d.Labels = append(d.Labels, edge.Node.Name)
	}
	d.Comments = comments(doc)
}

// readPull takes the description from the page, where it is server rendered as
// the first comment: the pull request payload carries no body.
func readPull(d *Data, emb embedded, doc *html.Node) {
	route := emb.Payload.PullRequestsLayoutRoute
	pr := route.PullRequest
	d.identify(route.Repository.OwnerLogin, route.Repository.Name, pr.Number)
	d.Title = cmp.Or(pr.Title, dom.Text(cmp.Or(jsIssueTitle.MatchFirst(doc), markdownTitle.MatchFirst(doc))))
	d.Body = markdownBody(doc)
	d.State = cmp.Or(normalizeState(pr.State), renderedState(doc))
	d.Author = cmp.Or(pr.Author.Login, dom.Text(author.MatchFirst(doc)))
	d.CreatedAt = pr.CreatedTime
	d.Comments = comments(doc)
}

func readRepo(d *Data, emb embedded, doc *html.Node) {
	var about string
	if sidebar := emb.Payload.SidebarAbout; sidebar != nil {
		about = sidebar.Description
		if sidebar.RepoName != "" {
			d.Owner, d.Repo = sidebar.OwnerLogin, sidebar.RepoName
		}
		for _, topic := range sidebar.Topics {
			d.Labels = append(d.Labels, topic.Name)
		}
	} else if name := dom.Text(itemName.MatchFirst(doc)); name != "" {
		d.Repo = name
		d.Owner = cmp.Or(dom.Text(itemAuthor.MatchFirst(doc)), d.Owner)
	}
	d.Body = strings.TrimSpace(about + "\n\n" + dom.Text(readmeArticle.MatchFirst(doc)))
}

func renderedState(doc *html.Node) string {
	return normalizeState(dom.Text(stateLabel.MatchFirst(doc)))
}

func markdownBody(doc *html.Node) string {
	return dom.Text(markdown.MatchFirst(doc))
}

var (
	timelineBody   = cascadia.MustCompile(".js-comment-body, [data-testid=markdown-body]")
	timelineAuthor = cascadia.MustCompile("a.author, a[data-testid=avatar-link]")
	relativeTime   = cascadia.MustCompile("relative-time")
)

// comments reads every comment body after the description, in the React
// issue viewer and in the server-rendered pull request timeline alike. Each
// body follows its own header's author link and timestamp in document order;
// timeline events in between carry theirs too, so the last ones seen win.
func comments(doc *html.Node) []Comment {
	out := []Comment{}
	var c Comment
	description := true
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		switch {
		case timelineBody.Match(n):
			if c.Body = dom.Text(n); !description && c.Body != "" {
				out = append(out, c)
			}
			c, description = Comment{}, false
			return
		case timelineAuthor.Match(n):
			c.Author = dom.Text(n)
		case relativeTime.Match(n):
			c.CreatedAt = cmp.Or(dom.UTC(time.RFC3339, dom.Attr(n, "datetime")), c.CreatedAt)
		}
		for child := n.FirstChild; child != nil; child = child.NextSibling {
			walk(child)
		}
	}
	walk(doc)
	return out
}

// discussionBody is the data-url of a discussion's opening post. GitHub
// swaps the page body in place on navigation, so the discussion the body
// names is checked against the URL.
var discussionBody = regexp.MustCompile(`^/([^/]+)/([^/]+)/discussions/(\d+)/body$`)

var (
	openingPost    = cascadia.MustCompile("[data-url#=(" + discussionBody.String() + ")]")
	categoryLink   = cascadia.MustCompile(`a[href*="/discussions/categories/"]`)
	closedState    = cascadia.MustCompile(`.State[title^="Status: Closed"]`)
	discussionPost = cascadia.MustCompile(".discussions-timeline-scroll-target[id^=discussioncomment-]")
	threadReply    = cascadia.MustCompile(".js-nested-comment-container, .js-nested-comment-container *")
	ownComment     = cascadia.MustCompile(".js-discussion-comment")
	commentHeader  = cascadia.MustCompile(".timeline-comment-header-text")
	commentBody    = cascadia.MustCompile(".js-comment-body")
	chosenAnswer   = cascadia.MustCompile(".timeline-chosen-answer")
	upvoteButton   = cascadia.MustCompile(".js-upvote-button")
	link           = cascadia.MustCompile("a")
	span           = cascadia.MustCompile("span")
)

func readDiscussion(d *Data, doc *html.Node) {
	opening := openingPost.MatchFirst(doc)
	if opening == nil {
		return
	}
	m := discussionBody.FindStringSubmatch(dom.Attr(opening, "data-url"))
	d.identify(m[1], m[2], dom.Int(m[3]))
	post := discussionComment(opening)
	d.Author, d.Body, d.CreatedAt, d.Score = post.Author, post.Body, post.CreatedAt, post.Score
	d.Title = dom.Text(jsIssueTitle.MatchFirst(doc))
	d.Category = dom.Text(categoryLink.MatchFirst(doc))
	d.State = "open"
	if closedState.MatchFirst(doc) != nil {
		d.State = "closed"
	}
	d.Comments = discussionComments(doc)
}

// discussionComments reads the comments after the opening post in order,
// each with the replies GitHub nests in its thread.
func discussionComments(doc *html.Node) []Comment {
	out := []Comment{}
	for _, n := range discussionPost.MatchAll(doc) {
		c := discussionComment(n)
		if last := len(out) - 1; threadReply.Match(n) && last >= 0 {
			out[last].Replies = append(out[last].Replies, c)
		} else {
			out = append(out, c)
		}
	}
	return out
}

// discussionComment reads one post from its own comment group, which holds
// none of the replies threaded under it.
func discussionComment(n *html.Node) Comment {
	own := ownComment.MatchFirst(n)
	header := dom.First(own, commentHeader)
	upvotes := dom.First(dom.First(own, upvoteButton), span)
	return Comment{
		Author:    dom.Text(dom.First(header, link)),
		Body:      dom.Text(dom.First(own, commentBody)),
		CreatedAt: dom.UTC(time.RFC3339, dom.Attr(dom.First(header, relativeTime), "datetime")),
		Score:     dom.Int(dom.Text(upvotes)),
		Answer:    dom.First(own, chosenAnswer) != nil,
	}
}

func normalizeState(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}
