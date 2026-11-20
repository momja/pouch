package server

import (
	"cmp"
	"encoding/xml"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const rssLimit = 50

type rssFeed struct {
	XMLName xml.Name   `xml:"rss"`
	Version string     `xml:"version,attr"`
	Channel rssChannel `xml:"channel"`
}

type rssChannel struct {
	Title       string    `xml:"title"`
	Link        string    `xml:"link"`
	Description string    `xml:"description"`
	Items       []rssItem `xml:"item"`
}

type rssItem struct {
	Title   string `xml:"title"`
	Link    string `xml:"link"`
	GUID    string `xml:"guid"`
	PubDate string `xml:"pubDate,omitempty"`
}

func (s *Server) handleRSS(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	entries, err := s.wallabag.listEntries(r.Context(), url.Values{
		"page": {"1"}, "perPage": {strconv.Itoa(rssLimit)},
	})
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}

	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	home := url.URL{Scheme: scheme, Host: r.Host, Path: "/"}
	feed := rssFeed{
		Version: "2.0",
		Channel: rssChannel{
			Title:       "Pouch",
			Link:        home.String(),
			Description: "Recently saved articles in Pouch",
		},
	}
	for _, it := range entries.Embedded.Items {
		reader := home
		reader.Fragment = "/read/" + strconv.Itoa(it.ID)
		item := rssItem{GUID: reader.String()}
		// Imported entries can lack a usable source URL, so fall back to Pouch.
		item.Link = item.GUID
		if u, err := url.Parse(strings.TrimSpace(it.URL)); err == nil &&
			(u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.User == nil {
			item.Link = u.String()
		}
		item.Title = cmp.Or(strings.TrimSpace(it.Title), item.Link)
		if it.CreatedAt != nil && !it.CreatedAt.IsZero() {
			item.PubDate = it.CreatedAt.UTC().Format(time.RFC1123Z)
		}
		feed.Channel.Items = append(feed.Channel.Items, item)
	}

	body, err := xml.Marshal(feed)
	if err != nil {
		http.Error(w, "Couldn't write RSS feed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/rss+xml; charset=utf-8")
	w.Write([]byte(xml.Header))
	w.Write(body)
}
