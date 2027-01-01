import { createBubble, updateBubbleIcon, updateBubbleCount } from "./ui/bubble";
import { createChatWindow } from "./ui/chatWindow";
import { WidgetSocket } from "./socket/WidgetSocket";
import { HaildeskWidgetConfig, ChatMessage, ChatAttachment, OrgConfig, Faq } from "./types";
import widgetCss from "./styles/widget.css?inline";
import {
  readStoredCustomerName,
  readStoredCustomerEmail,
  storeCustomerName,
  storeCustomerEmail,
  readStoredConversationId,
  storeConversationId,
  clearStoredConversationId,
  resolveAnonymousCustomerId,
} from "./lib/anonymousCustomer";

declare global {
  interface Window {
    Haildesk?: {
      widget: HaildeskWidget;
      open: () => void;
      close: () => void;
      destroy: () => void;
      setCustomStyles: (css: string) => void;
    };
  }
}

export class HaildeskWidget {
  private readonly apiKey: string;
  private readonly apiUrl: string;
  private customStyles: string;
  private customerConfig: Omit<HaildeskWidgetConfig, "apiKey" | "apiUrl"> & { anonymousId: string };
  /** The email the embedding site signed, so a typed-in replacement drops the signature. */
  private readonly signedEmail: string | undefined;

  private shadowRoot: ShadowRoot | null = null;
  private hostEl: HTMLDivElement | null = null;
  private bubbleEl: HTMLButtonElement | null = null;
  private windowEl: HTMLDivElement | null = null;
  private customStyleEl: HTMLStyleElement | null = null;
  private isOpen = false;
  private unreadCount = 0;

  private socket: WidgetSocket | null = null;
  private conversationId: string | null = null;
  private faqs: Faq[] = [];
  private addMessageToWindow: ((msg: ChatMessage) => void) | null = null;
  private updateMessageInWindow: ((id: string, patch: { body?: string; deletedAt?: Date | null }) => void) | null = null;
  private removeMessageFromWindow: ((id: string) => void) | null = null;
  private confirmMessageInWindow: ((tempId: string, serverId: string) => void) | null = null;
  private localMessageSeq = 0;
  private showTyping: (() => void) | null = null;
  private hideTyping: (() => void) | null = null;
  private enableInput: (() => void) | null = null;
  private updateDisclosure: ((text: string) => void) | null = null;
  private updateHeaderTitle: ((name: string) => void) | null = null;
  private showResolveOption: (() => void) | null = null;

  private orgConfig: OrgConfig = {
    greeting: "Hi! How can we help you today?",
    position: "bottom-right",
    primaryColor: "#4F46E5",
    iconColor: "#ffffff",
    secondaryColor: "#1e2a3a",
    isOnline: true,
    offlineMessage:
      "We're currently offline. Leave a message and we'll get back to you.",
    orgName: "Support",
    orgLogoUrl: null,
    aiEnabled: false,
    aiPersonaName: "Assistant",
    aiPersonaAvatar: "",
    disclosureEnabled: true,
    disclosureText: "✦ AI-assisted",
    disclosureLiveText: "✦ Live support",
  };

  constructor(config: HaildeskWidgetConfig) {
    this.apiKey = config.apiKey;
    this.apiUrl = config.apiUrl ?? import.meta.env.VITE_API_URL ?? "http://localhost:3001";
    this.customStyles = config.customStyles ?? "";

    const storedName = readStoredCustomerName();
    const storedEmail = readStoredCustomerEmail();

    // Always kept, even for identified users: if the site's customerId can't be
    // verified, the server falls back to this browser's own anonymous id.
    const anonymousId = resolveAnonymousCustomerId();
    const resolvedCustomerId = config.customerId ?? anonymousId;
    const customerEmail = config.customerEmail ?? storedEmail ?? undefined;
    this.signedEmail = config.emailHash ? config.customerEmail : undefined;

    this.customerConfig = {
      customerId: resolvedCustomerId,
      customerEmail,
      customerName: config.customerName ?? storedName ?? undefined,
      userHash: config.customerId ? config.userHash : undefined,
      emailHash: customerEmail && customerEmail === this.signedEmail ? config.emailHash : undefined,
      anonymousId,
    };

    this.conversationId = readStoredConversationId();
  }

  async init(): Promise<void> {
    await Promise.all([this.loadOrgConfig(), this.loadFaqs()]);
    // The business uses the widget on another website. Say so only to them, in their dashboard.
    if (this.orgConfig.siteAllowed === false) return;
    this.createShadowDOM();
    this.renderBubble();
    this.renderWindow();
    this.initSocket();
  }

  private async loadOrgConfig(): Promise<void> {
    try {
      const res = await fetch(`${this.apiUrl}/widget/widget-config`, {
        headers: { "X-API-Key": this.apiKey },
      });
      if (res.ok) {
        const data = (await res.json()) as { data?: Partial<OrgConfig> };
        if (data.data) {
          this.orgConfig = { ...this.orgConfig, ...data.data };
        }
      }
    } catch {
      // silently use defaults
    }
  }

  private async loadFaqs(): Promise<void> {
    try {
      const res = await fetch(`${this.apiUrl}/widget/faqs`, {
        headers: { "X-API-Key": this.apiKey },
      });
      if (res.ok) {
        const data = (await res.json()) as { data?: Faq[] };
        this.faqs = data.data ?? [];
      }
    } catch {
      // silently show no FAQs
    }
  }

  private createShadowDOM(): void {
    this.hostEl = document.createElement("div");
    this.hostEl.id = "haildesk-widget-host";
    this.hostEl.setAttribute("data-haildesk", "true");

    this.shadowRoot = this.hostEl.attachShadow({ mode: "open" });

    if (!document.getElementById("haildesk-fredoka-font")) {
      const link = document.createElement("link");
      link.id = "haildesk-fredoka-font";
      link.rel = "stylesheet";
      link.href =
        "https://fonts.googleapis.com/css2?family=Fredoka:wght@300;400;500;600;700&display=swap";
      document.head.appendChild(link);
    }

    const fontLink = document.createElement("link");
    fontLink.rel = "stylesheet";
    fontLink.href =
      "https://fonts.googleapis.com/css2?family=Fredoka:wght@300;400;500;600;700&display=swap";
    this.shadowRoot.appendChild(fontLink);

    const styleEl = document.createElement("style");
    styleEl.textContent = widgetCss;
    this.shadowRoot.appendChild(styleEl);

    this.customStyleEl = document.createElement("style");
    this.customStyleEl.setAttribute("data-haildesk-custom-styles", "");
    this.customStyleEl.textContent = this.customStyles;
    this.shadowRoot.appendChild(this.customStyleEl);

    document.body.appendChild(this.hostEl);
  }

  private renderBubble(): void {
    if (!this.shadowRoot) return;

    this.bubbleEl = createBubble(() => this.toggle(), {
      position: this.orgConfig.position,
      primaryColor: this.orgConfig.primaryColor,
      iconColor: this.orgConfig.iconColor,
      unreadCount: this.unreadCount,
    });

    this.shadowRoot.appendChild(this.bubbleEl);
  }

  private renderWindow(): void {
    if (!this.shadowRoot) return;

    // A signed-in user the site vouches for (customerId + userHash) isn't asked for an
    // email: the site already has it. They're only asked for a name if none was passed.
    // An unsigned customerId still gets the full prompt, since once identity
    // verification is enforced the server treats that visitor as anonymous.
    const vouchedUser = !!this.customerConfig.userHash;
    const hasName = !!this.customerConfig.customerName;
    const hasEmail = !!this.customerConfig.customerEmail;
    const needsContactPrompt = vouchedUser ? !hasName : !hasName || !hasEmail;

    const windowConfig = {
      ...this.orgConfig,
      headerTitle: this.orgConfig.orgName,
      aiPersonaAvatar: this.orgConfig.aiPersonaAvatar,
      disclosureEnabled: this.orgConfig.disclosureEnabled,
      disclosureText: this.orgConfig.disclosureText,
      requireNamePrompt: needsContactPrompt,
      askEmail: !vouchedUser,
      apiUrl: this.apiUrl,
      apiKey: this.apiKey,
      faqs: this.faqs,
      onContactProvided: ({ name, email }: { name: string; email: string }) => {
        storeCustomerName(name);
        // Empty when the prompt only asked for a name — keep whatever email we had.
        if (email) storeCustomerEmail(email);
        const customerEmail = email || this.customerConfig.customerEmail;
        this.customerConfig = {
          ...this.customerConfig,
          customerName: name,
          customerEmail,
          emailHash:
            customerEmail && customerEmail === this.signedEmail ? this.customerConfig.emailHash : undefined,
        };
        this.socket?.disconnect();
        this.initSocket();
        this.enableInput?.();
      },
    };

    const { element, addMessage, updateMessage, removeMessage, confirmMessage, showTyping, hideTyping, enableInput, updateDisclosure, updateHeaderTitle, showResolveOption } =
      createChatWindow(windowConfig, (body, attachments) => this.handleSendMessage(body, attachments), (satisfied) => this.handleResolve(satisfied));

    this.windowEl = element;
    this.addMessageToWindow = addMessage;
    this.updateMessageInWindow = updateMessage;
    this.removeMessageFromWindow = removeMessage;
    this.confirmMessageInWindow = confirmMessage;
    this.showTyping = showTyping;
    this.hideTyping = hideTyping;
    this.enableInput = enableInput;
    this.updateDisclosure = updateDisclosure;
    this.updateHeaderTitle = updateHeaderTitle;
    this.showResolveOption = showResolveOption;

    const closeBtn = element.querySelector(".haildesk-close-btn");
    closeBtn?.addEventListener("click", () => this.close());

    this.shadowRoot.appendChild(element);
  }

  private initSocket(): void {
    this.socket = new WidgetSocket({
      apiUrl: this.apiUrl,
      apiKey: this.apiKey,
      customerId: this.customerConfig.customerId,
      customerEmail: this.customerConfig.customerEmail,
      customerName: this.customerConfig.customerName,
      userHash: this.customerConfig.userHash,
      emailHash: this.customerConfig.emailHash,
      anonymousId: this.customerConfig.anonymousId,
      conversationId: this.conversationId ?? undefined,
    });

    this.socket.onConnect(() => {
      if (this.conversationId) {
        this.loadConversationHistory(this.conversationId);
      }
    });

    this.socket.onMessage((message) => {
      this.addMessageToWindow?.({
        id: message.id,
        body: message.body,
        senderType: message.senderType,
        createdAt: new Date(message.createdAt),
        attachments: message.attachments,
        editedAt: message.editedAt,
        deletedAt: message.deletedAt,
      });

      if (message.senderType === 'ai' || message.senderType === 'agent') {
        this.showResolveOption?.();
      }

      if (message.senderType === 'agent' && this.orgConfig.disclosureEnabled) {
        this.updateDisclosure?.(this.orgConfig.disclosureLiveText ?? '✦ Live support');
      }

      if (message.senderType === 'agent' && message.senderName) {
        this.updateHeaderTitle?.(message.senderName);
      } else if (message.senderType === 'ai') {
        this.updateHeaderTitle?.(this.orgConfig.aiPersonaName ?? 'Assistant');
      }

      if (!this.isOpen) {
        this.unreadCount++;
        if (this.bubbleEl) {
          updateBubbleCount(this.bubbleEl, this.unreadCount);
        }
      }
    });

    this.socket.onMessageUpdated((message) => {
      this.updateMessageInWindow?.(message.id, { body: message.body });
    });

    this.socket.onMessageDeleted((messageId) => {
      this.removeMessageFromWindow?.(messageId);
    });

    this.socket.onTypingStart(() => this.showTyping?.());
    this.socket.onTypingStop(() => this.hideTyping?.());

    this.socket.connect();
  }

  private loadConversationHistory(conversationId: string): void {
    this.socket?.fetchMessages(conversationId, (messages) => {
      messages.forEach((msg) => {
        this.addMessageToWindow?.({
          id: msg.id,
          body: msg.body,
          senderType: msg.senderType,
          createdAt: new Date(msg.createdAt),
          attachments: msg.attachments,
          editedAt: msg.editedAt,
          deletedAt: msg.deletedAt,
        });
      });
      if (messages.length > 0) {
        this.showResolveOption?.();
      }
      const lastResponder = [...messages].reverse().find((m) => m.senderType === 'agent' || m.senderType === 'ai');
      if (lastResponder?.senderType === 'agent' && lastResponder.senderName) {
        this.updateHeaderTitle?.(lastResponder.senderName);
      } else if (lastResponder?.senderType === 'ai') {
        this.updateHeaderTitle?.(this.orgConfig.aiPersonaName ?? 'Assistant');
      }
    });
  }

  private handleSendMessage(body: string, attachments?: ChatAttachment[]): void {
    // Shown straight away under a temporary id; swapped for the server's id once sent.
    const tempId = `local-${Date.now()}-${++this.localMessageSeq}`;
    this.addMessageToWindow?.({
      id: tempId,
      body,
      senderType: "customer",
      createdAt: new Date(),
      attachments,
    });

    this.socket?.sendMessage(body, (confirmedConversationId, messageId) => {
      if (messageId) this.confirmMessageInWindow?.(tempId, messageId);
      if (this.conversationId !== confirmedConversationId) {
        this.conversationId = confirmedConversationId;
        storeConversationId(confirmedConversationId);
      }
    }, attachments);
  }

  private async handleResolve(satisfied: boolean): Promise<void> {
    if (!this.conversationId) return;
    try {
      await fetch(`${this.apiUrl}/widget/conversations/${this.conversationId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
        body: JSON.stringify({
          satisfied,
          customerId: this.customerConfig.customerId,
          userHash: this.customerConfig.userHash,
          anonymousId: this.customerConfig.anonymousId,
        }),
      });
    } catch {
      // fire-and-forget — UI already shows closed state
    }
    // Clear stored conversation so next open starts fresh
    this.conversationId = null;
    clearStoredConversationId();
  }

  open(): void {
    if (!this.windowEl || !this.bubbleEl) return;
    this.isOpen = true;
    this.windowEl.classList.remove("haildesk-window--hidden");
    updateBubbleIcon(this.bubbleEl, true);

    this.unreadCount = 0;
    updateBubbleCount(this.bubbleEl, 0);
  }

  close(): void {
    if (!this.windowEl || !this.bubbleEl) return;
    this.isOpen = false;
    this.windowEl.classList.add("haildesk-window--hidden");
    updateBubbleIcon(this.bubbleEl, false);
  }

  toggle(): void {
    if (this.isOpen) {
      this.close();
    } else {
      this.open();
    }
  }

  /**
   * Replaces the current custom CSS without recreating the widget.
   * Custom CSS is loaded after Haildesk's built-in CSS and therefore wins
   * when selectors have the same specificity.
   */
  setCustomStyles(css: string): void {
    this.customStyles = css;
    if (this.customStyleEl) {
      this.customStyleEl.textContent = css;
    }
  }

  destroy(): void {
    this.socket?.disconnect();
    this.hostEl?.remove();
    this.hostEl = null;
    this.shadowRoot = null;
    this.bubbleEl = null;
    this.windowEl = null;
    this.customStyleEl = null;
    this.socket = null;
  }

  static init(config: HaildeskWidgetConfig): void {
    if (window.Haildesk) {
      console.warn('[Haildesk] Widget already initialized');
      return;
    }
    const widget = new HaildeskWidget(config);
    window.Haildesk = {
      widget,
      open: () => widget.open(),
      close: () => widget.close(),
      destroy: () => widget.destroy(),
      setCustomStyles: (css: string) => widget.setCustomStyles(css),
    };
    widget.init().catch((err: unknown) => {
      console.error('[Haildesk] Initialization failed:', err);
    });
  }
}
