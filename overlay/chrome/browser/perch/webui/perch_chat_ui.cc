// Copyright 2026 The Perch Authors
// Use of this source code is governed by the MIT license in Perch's LICENSE file.

#include "chrome/browser/perch/webui/perch_chat_ui.h"

#include "chrome/browser/perch/webui/perch_shell_handler.h"
#include "chrome/browser/perch/webui/perch_ui_source.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_data_source.h"
#include "content/public/common/bindings_policy.h"
#include "content/public/common/url_constants.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/native_theme/native_theme.h"

namespace perch {

namespace {

// Keeps chrome://perch-chat and its chrome-untrusted://perch-chat OOPIF iframe
// transparent over the unified macOS Liquid Glass sheet (matching the side
// panel's CloseWatcher in perch_side_panel_controller.cc).
class PerchChatTransparencyHelper
    : public content::WebContentsObserver,
      public content::WebContentsUserData<PerchChatTransparencyHelper> {
 public:
  ~PerchChatTransparencyHelper() override = default;

  void Apply() {
    if (!web_contents()) {
      return;
    }
    if (ui::NativeTheme::GetInstanceForNativeUi()->preferred_contrast() ==
        ui::NativeTheme::PreferredContrast::kMore) {
      return;
    }
    web_contents()->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
    web_contents()->ForEachRenderFrameHost([](content::RenderFrameHost* host) {
      if (host && host->GetView()) {
        host->GetView()->SetBackgroundColor(SK_ColorTRANSPARENT);
      }
    });
    if (content::RenderWidgetHostView* rwhv =
            web_contents()->GetRenderWidgetHostView()) {
      rwhv->SetBackgroundColor(SK_ColorTRANSPARENT);
    }
  }

  void RenderViewReady() override { Apply(); }

  void RenderFrameCreated(content::RenderFrameHost* host) override {
    if (host && host->GetView() &&
        ui::NativeTheme::GetInstanceForNativeUi()->preferred_contrast() !=
            ui::NativeTheme::PreferredContrast::kMore) {
      host->GetView()->SetBackgroundColor(SK_ColorTRANSPARENT);
    }
    Apply();
  }

  void RenderFrameHostChanged(content::RenderFrameHost* old_host,
                              content::RenderFrameHost* new_host) override {
    if (new_host && new_host->GetView() &&
        ui::NativeTheme::GetInstanceForNativeUi()->preferred_contrast() !=
            ui::NativeTheme::PreferredContrast::kMore) {
      new_host->GetView()->SetBackgroundColor(SK_ColorTRANSPARENT);
    }
    Apply();
  }

  void DidFinishNavigation(content::NavigationHandle* handle) override {
    Apply();
  }

 private:
  friend class content::WebContentsUserData<PerchChatTransparencyHelper>;
  explicit PerchChatTransparencyHelper(content::WebContents* contents)
      : content::WebContentsObserver(contents),
        content::WebContentsUserData<PerchChatTransparencyHelper>(*contents) {
    Apply();
  }

  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

WEB_CONTENTS_USER_DATA_KEY_IMPL(PerchChatTransparencyHelper);

}  // namespace

PerchChatUIConfig::PerchChatUIConfig()
    : DefaultWebUIConfig(content::kChromeUIScheme, kChatHost) {}

PerchChatFrameUIConfig::PerchChatFrameUIConfig()
    : DefaultWebUIConfig(content::kChromeUIUntrustedScheme, kChatHost) {}

PerchChatUI::PerchChatUI(content::WebUI* web_ui)
    : content::WebUIController(web_ui) {
  // The shell has bindings and no network; the chat frame has the network
  // and no bindings.
  web_ui->AddRequestableScheme(content::kChromeUIUntrustedScheme);
  content::WebUIDataSource* source = content::WebUIDataSource::CreateAndAdd(
      web_ui->GetWebContents()->GetBrowserContext(), kChatHost);
  ServePerchPages(source, "shell-chat.html", PageKind::kShell);
  web_ui->AddMessageHandler(std::make_unique<PerchShellHandler>());
  PerchChatTransparencyHelper::CreateForWebContents(web_ui->GetWebContents());
  if (auto* helper =
          PerchChatTransparencyHelper::FromWebContents(web_ui->GetWebContents())) {
    helper->Apply();
  }
}

PerchChatFrameUI::PerchChatFrameUI(content::WebUI* web_ui)
    : ui::UntrustedWebUIController(web_ui) {
  content::WebUIDataSource* source = content::WebUIDataSource::CreateAndAdd(
      web_ui->GetWebContents()->GetBrowserContext(), kChatFrameURL);
  ServePerchPages(source, "chat.html", PageKind::kChat);
  source->AddFrameAncestor(GURL(kChatURL));
  if (auto* helper =
          PerchChatTransparencyHelper::FromWebContents(web_ui->GetWebContents())) {
    helper->Apply();
  }
}

PerchChatFrameUI::~PerchChatFrameUI() = default;

WEB_UI_CONTROLLER_TYPE_IMPL(PerchChatFrameUI)

PerchChatUI::~PerchChatUI() = default;

WEB_UI_CONTROLLER_TYPE_IMPL(PerchChatUI)

}  // namespace perch
