// Copyright 2026 The Perch Authors
// Use of this source code is governed by the MIT license in Perch's LICENSE file.

#include "chrome/browser/perch/memory_saver/memory_saver_settings.h"

#include <algorithm>
#include <array>
#include <string_view>
#include <vector>

#include "base/memory/weak_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/performance_manager/policies/cannot_discard_reason.h"
#include "chrome/browser/performance_manager/policies/discard_eligibility_policy.h"
#include "chrome/browser/perch/agent/perch_devtools.h"
#include "chrome/browser/perch/memory_saver/sleep_controller.h"
#include "chrome/browser/perch/memory_saver/sleep_rules.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/resource_coordinator/tab_lifecycle_unit_external.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "components/performance_manager/public/graph/graph.h"
#include "components/performance_manager/public/graph/page_node.h"
#include "components/performance_manager/public/performance_manager.h"
#include "components/sessions/content/session_tab_helper.h"
#include "content/public/browser/web_contents.h"

namespace perch {

namespace {

// The longest wait the page offers is 4 hours; a day is the most Perch takes.
constexpr int kMaxTimeoutMinutes = 24 * 60;

using performance_manager::policies::CannotDiscardReason;
using performance_manager::policies::DiscardEligibilityPolicy;

// A reason in ui-pages' TabAwake words, or null for one that passes with time.
const char* AwakeWord(CannotDiscardReason reason) {
  switch (reason) {
    case CannotDiscardReason::kVisible:
    case CannotDiscardReason::kActiveTab:
      return "open";
    case CannotDiscardReason::kAudible:
    case CannotDiscardReason::kRecentlyAudible:
      return "sound";
    case CannotDiscardReason::kPictureInPicture:
      return "pip";
    case CannotDiscardReason::kPdf:
      return "pdf";
    case CannotDiscardReason::kOptedOut:
      return "exempt";
    case CannotDiscardReason::kNotificationsEnabled:
      return "notifications";
    case CannotDiscardReason::kCapturingVideo:
    case CannotDiscardReason::kCapturingAudio:
    case CannotDiscardReason::kBeingMirrored:
    case CannotDiscardReason::kCapturingWindow:
    case CannotDiscardReason::kCapturingDisplay:
      return "sharing";
    case CannotDiscardReason::kConnectedToBluetooth:
    case CannotDiscardReason::kConnectedToUSB:
      return "device";
    case CannotDiscardReason::kPinnedTab:
      return "pinned";
    case CannotDiscardReason::kDevToolsOpen:
      return "devtools";
    case CannotDiscardReason::kBackgroundActivity:
      return "updates";
    case CannotDiscardReason::kFormInteractions:
    case CannotDiscardReason::kUserEdits:
      return "typing";
    default:
      return nullptr;
  }
}

// What a tab is in the middle of, most important first: sleeping would lose
// what was typed or cut something off. ui-pages' Performance.tsx has the same
// words.
constexpr auto kBusyWords = std::to_array<std::string_view>(
    {"typing", "sharing", "sound", "pip", "device", "open", "agent"});

// What keeps the page awake; anything it is in the middle of comes first.
const char* WhyAwake(content::WebContents* contents,
                     const performance_manager::PageNode* page) {
  if (IsClaimedByAgent(contents)) {
    return "agent";
  }
  auto* policy = performance_manager::PerformanceManager::GetGraph()
                     ->GetRegisteredObjectAs<DiscardEligibilityPolicy>();
  if (!policy) {
    return nullptr;
  }
  std::vector<CannotDiscardReason> reasons;
  policy->CanDiscard(page, DiscardEligibilityPolicy::DiscardReason::PROACTIVE,
                     /*ignore_recent_visibility=*/true, &reasons);
  const char* best = nullptr;
  auto best_rank = kBusyWords.end();
  for (CannotDiscardReason reason : reasons) {
    const char* word = AwakeWord(reason);
    if (!word) {
      continue;
    }
    auto rank = std::ranges::find(kBusyWords, std::string_view(word));
    if (!best || rank < best_rank) {
      best = word;
      best_rank = rank;
    }
  }
  return best;
}

bool IsBusy(const char* awake) {
  return awake && std::ranges::contains(kBusyWords, std::string_view(awake));
}

}  // namespace

base::DictValue GetMemorySaverSettings(Profile* profile) {
  return base::DictValue()
      .Set("timeoutMinutes", GetSleepTimeoutMinutes())
      .Set("sleepPinned", SleepsPinnedTabs())
      .Set("rules", RulesToList(GetSleepRules(profile)));
}

base::expected<base::DictValue, std::string> SetMemorySaverSettings(
    Profile* profile,
    const base::DictValue& patch) {
  const base::Value* timeout = patch.Find("timeoutMinutes");
  if (timeout && IsMemorySaverManaged()) {
    return base::unexpected("Managed by your organization");
  }
  if (timeout && (!timeout->is_int() || timeout->GetInt() < 0 ||
                  timeout->GetInt() > kMaxTimeoutMinutes)) {
    return base::unexpected("Choose a time between 0 minutes and a day");
  }
  const base::Value* sleep_pinned = patch.Find("sleepPinned");
  if (sleep_pinned && !sleep_pinned->is_bool()) {
    return base::unexpected("Send sleepPinned as true or false");
  }
  const base::Value* rules = patch.Find("rules");
  if (rules && !rules->is_list()) {
    return base::unexpected("Send the rules as a list");
  }
  if (rules) {
    std::vector<SleepRule> parsed = RulesFromList(rules->GetList());
    if (parsed.size() != rules->GetList().size()) {
      return base::unexpected("One of the rules isn't one Perch can read");
    }
    SetSleepRules(profile, parsed);
  }
  if (timeout) {
    SetSleepTimeoutMinutes(timeout->GetInt());
  }
  if (sleep_pinned) {
    SetSleepsPinnedTabs(sleep_pinned->GetBool());
  }
  return GetMemorySaverSettings(profile);
}

base::expected<base::DictValue, std::string> AddSleepRule(
    Profile* profile,
    const std::string& input) {
  base::expected<SleepRule, std::string> rule = ParseSleepPattern(input);
  if (!rule.has_value()) {
    return base::unexpected(rule.error());
  }
  std::vector<SleepRule> rules = GetSleepRules(profile);
  if (std::find(rules.begin(), rules.end(), *rule) == rules.end()) {
    rules.push_back(*rule);
    SetSleepRules(profile, rules);
  }
  return GetMemorySaverSettings(profile);
}

base::ListValue ListTabMemory(Profile* profile) {
  base::ListValue list;
  for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile) {
      continue;
    }
    TabStripModel* tabs = browser->GetTabStripModel();
    for (int i = 0; i < tabs->count(); ++i) {
      content::WebContents* contents = tabs->GetWebContentsAt(i);
      const bool asleep = contents->WasDiscarded();
      int64_t bytes = 0;
      const char* awake = nullptr;
      if (!asleep) {
        base::WeakPtr<performance_manager::PageNode> page =
            performance_manager::PerformanceManager::
                GetPrimaryPageNodeForWebContents(contents);
        if (page) {
          bytes = page->EstimatePrivateFootprintSize().InBytes();
          awake = WhyAwake(contents, page.get());
        }
      }
      base::DictValue tab =
          base::DictValue()
              .Set("id", sessions::SessionTabHelper::IdForTab(contents).id())
              .Set("title", base::UTF16ToUTF8(contents->GetTitle()))
              .Set("url", contents->GetVisibleURL().spec())
              .Set("bytes", static_cast<double>(bytes))
              .Set("asleep", asleep);
      if (awake) {
        tab.Set("awake", awake);
      }
      list.Append(std::move(tab));
    }
  }
  return list;
}

bool SleepTab(Profile* profile, int id) {
  for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile) {
      continue;
    }
    TabStripModel* tabs = browser->GetTabStripModel();
    for (int i = 0; i < tabs->count(); ++i) {
      content::WebContents* contents = tabs->GetWebContentsAt(i);
      if (sessions::SessionTabHelper::IdForTab(contents).id() != id) {
        continue;
      }
      if (i == tabs->active_index() || IsClaimedByAgent(contents) ||
          contents->GetVisibility() == content::Visibility::VISIBLE) {
        return false;
      }
      // Asked again here: the page may have started a call or been typed in
      // since the list was shown, and an EXTERNAL discard checks nothing.
      base::WeakPtr<performance_manager::PageNode> page = performance_manager::
          PerformanceManager::GetPrimaryPageNodeForWebContents(contents);
      if (!page || IsBusy(WhyAwake(contents, page.get()))) {
        return false;
      }
      auto* unit =
          resource_coordinator::TabLifecycleUnitExternal::FromWebContents(
              contents);
      return unit &&
             unit->DiscardTab(mojom::LifecycleUnitDiscardReason::EXTERNAL);
    }
  }
  return false;
}

}  // namespace perch
