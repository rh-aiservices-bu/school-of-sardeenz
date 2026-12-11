import { ReactNode, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Page,
  Masthead,
  MastheadMain,
  MastheadToggle,
  MastheadBrand,
  MastheadLogo,
  MastheadContent,
  PageSidebar,
  PageSidebarBody,
  Nav,
  NavGroup,
  NavItem,
  Toolbar,
  ToolbarContent,
  ToolbarGroup,
  ToolbarItem,
  ToggleGroup,
  ToggleGroupItem,
  Dropdown,
  DropdownItem,
  DropdownList,
  MenuToggle,
  Button,
  SkipToContent,
} from '@patternfly/react-core';
import { BarsIcon, SunIcon, MoonIcon, UserIcon } from '@patternfly/react-icons';
import { useTranslation } from 'react-i18next';
import { useTheme } from '../contexts/ThemeContext';
import { useNotifications } from '../contexts/NotificationContext';
import { useAuth } from '../contexts/AuthContext';
import { useRepoStats } from '../hooks/useRepoStats';
import {
  sardeenzIcon,
  githubLogo,
  githubLogoWhite,
  starLogo,
  starLogoWhite,
  forkLogo,
  forkLogoWhite,
} from '../assets';
import { NotificationDrawer, NotificationBadgeButton } from './NotificationDrawer';
import { AlertToastGroup } from './AlertToastGroup';

/**
 * Group titles sit flush left; the clickable items are indented (on the link itself, so the
 * active marker stays at the sidebar edge) to show they belong to the group above them.
 */
const NAV_ITEM_STYLE = { paddingLeft: 'var(--pf-t--global--spacer--md)' } as const;

interface AppLayoutProps {
  children: ReactNode;
}

export function AppLayout({ children }: AppLayoutProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation('common');
  const { isDarkTheme, setDarkTheme } = useTheme();
  const { toastNotifications, removeToastNotification, unreadCount } = useNotifications();
  const { user, authMode, logout } = useAuth();

  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isUserDropdownOpen, setIsUserDropdownOpen] = useState(false);
  const { data: repoStats } = useRepoStats();
  const repoStars = repoStats?.stars ?? null;
  const repoForks = repoStats?.forks ?? null;

  const onUserDropdownToggle = () => {
    setIsUserDropdownOpen(!isUserDropdownOpen);
  };

  const onUserDropdownSelect = () => {
    setIsUserDropdownOpen(false);
  };

  const headerToolbar = (
    <Toolbar isFullHeight isStatic>
      <ToolbarContent>
        <ToolbarGroup
          variant="action-group-plain"
          align={{ default: 'alignEnd' }}
          gap={{ default: 'gapMd' }}
        >
          {/* Theme Toggle */}
          <ToolbarItem>
            <ToggleGroup aria-label={t('theme.toggle')}>
              <ToggleGroupItem
                icon={<SunIcon />}
                aria-label={t('theme.light')}
                isSelected={!isDarkTheme}
                onChange={() => setDarkTheme(false)}
              />
              <ToggleGroupItem
                icon={<MoonIcon />}
                aria-label={t('theme.dark')}
                isSelected={isDarkTheme}
                onChange={() => setDarkTheme(true)}
              />
            </ToggleGroup>
          </ToolbarItem>

          {/* Notification Badge */}
          <ToolbarItem>
            <NotificationBadgeButton
              onClick={() => setIsDrawerOpen(!isDrawerOpen)}
              unreadCount={unreadCount}
            />
          </ToolbarItem>

          {/* User Dropdown */}
          <ToolbarItem>
            <Dropdown
              isOpen={isUserDropdownOpen}
              onSelect={onUserDropdownSelect}
              onOpenChange={(isOpen: boolean) => setIsUserDropdownOpen(isOpen)}
              popperProps={{ position: 'right' }}
              toggle={(toggleRef) => (
                <MenuToggle
                  ref={toggleRef}
                  onClick={onUserDropdownToggle}
                  isExpanded={isUserDropdownOpen}
                  icon={<UserIcon />}
                >
                  {user?.username || 'User'}
                  {user?.roles?.includes('admin')
                    ? ' (admin)'
                    : user?.roles?.includes('admin-readonly')
                      ? ' (admin-readonly)'
                      : ''}
                </MenuToggle>
              )}
            >
              <DropdownList>
                <DropdownItem
                  key="logout"
                  isDisabled={authMode === 'none'}
                  onClick={() => {
                    logout();
                    onUserDropdownSelect();
                  }}
                >
                  {t('userMenu.logout')}
                </DropdownItem>
              </DropdownList>
            </Dropdown>
          </ToolbarItem>
        </ToolbarGroup>
      </ToolbarContent>
    </Toolbar>
  );

  const masthead = (
    <Masthead>
      <MastheadMain>
        <MastheadToggle>
          <Button
            variant="plain"
            onClick={() => setIsSidebarOpen(!isSidebarOpen)}
            aria-label="Global navigation"
          >
            <BarsIcon />
          </Button>
        </MastheadToggle>
        <MastheadBrand>
          <MastheadLogo>
            <Link
              to="/"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                color: 'inherit',
                textDecoration: 'none',
              }}
            >
              <img src={sardeenzIcon} alt="" style={{ height: '34px' }} />
              {/* Wordmark set in the heading face, matching the design reference (dark navy/light
                  by theme); the fish icon stays the unchanged brand mark. */}
              <span
                style={{
                  fontFamily: 'var(--pf-t--global--font--family--heading)',
                  fontSize: '25px',
                  fontWeight: 'var(--pf-t--global--font--weight--bold)',
                  letterSpacing: '-0.01em',
                  lineHeight: 1,
                  color: 'var(--sdz-text)',
                }}
              >
                Sardeenz
              </span>
            </Link>
          </MastheadLogo>
        </MastheadBrand>
      </MastheadMain>
      <MastheadContent>{headerToolbar}</MastheadContent>
    </Masthead>
  );

  const sidebar = (
    <PageSidebar isSidebarOpen={isSidebarOpen}>
      <PageSidebarBody
        isFilled
        style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
      >
        <Nav>
          <NavGroup title={t('nav.groups.runtime')}>
            <NavItem
              style={NAV_ITEM_STYLE}
              itemId="/"
              isActive={location.pathname === '/'}
              onClick={() => void navigate('/')}
            >
              {t('nav.clusterOverview')}
            </NavItem>
            <NavItem
              style={NAV_ITEM_STYLE}
              itemId="/models"
              isActive={location.pathname.startsWith('/models')}
              onClick={() => void navigate('/models')}
            >
              {t('nav.models')}
            </NavItem>
            <NavItem
              style={NAV_ITEM_STYLE}
              itemId="/playground"
              isActive={location.pathname.startsWith('/playground')}
              onClick={() => void navigate('/playground')}
            >
              {t('nav.playground')}
            </NavItem>
          </NavGroup>
          <NavGroup title={t('nav.groups.fleet')}>
            <NavItem
              style={NAV_ITEM_STYLE}
              itemId="/workers"
              isActive={
                location.pathname.startsWith('/workers') ||
                location.pathname.startsWith('/gpu-memory')
              }
              onClick={() => void navigate('/workers')}
            >
              {t('nav.workers')}
            </NavItem>
            <NavItem
              style={NAV_ITEM_STYLE}
              itemId="/rebalancing"
              isActive={location.pathname.startsWith('/rebalancing')}
              onClick={() => void navigate('/rebalancing')}
            >
              {t('nav.rebalancing')}
            </NavItem>
          </NavGroup>
          <NavGroup title={t('nav.groups.insight')}>
            <NavItem
              style={NAV_ITEM_STYLE}
              itemId="/metrics"
              isActive={location.pathname.startsWith('/metrics')}
              onClick={() => void navigate('/metrics')}
            >
              {t('nav.metrics')}
            </NavItem>
          </NavGroup>
          {(authMode === 'none' ||
            user?.roles.includes('admin') ||
            user?.roles.includes('admin-readonly')) && (
            <NavGroup title={t('nav.groups.admin')}>
              <NavItem
                style={NAV_ITEM_STYLE}
                itemId="/catalog"
                isActive={location.pathname.startsWith('/catalog')}
                onClick={() => void navigate('/catalog')}
              >
                {t('nav.catalog')}
              </NavItem>
              <NavItem
                style={NAV_ITEM_STYLE}
                itemId="/weights"
                isActive={location.pathname.startsWith('/weights')}
                onClick={() => void navigate('/weights')}
              >
                {t('nav.weights')}
              </NavItem>
            </NavGroup>
          )}
        </Nav>
        <aside
          role="complementary"
          aria-label={t('sidebar.about')}
          style={{
            marginTop: 'auto',
            padding: '1rem',
            width: '100%',
            boxSizing: 'border-box',
            textAlign: 'center',
            color: 'var(--sdz-text-muted)',
            fontSize: 'var(--pf-t--global--font--size--sm)',
            lineHeight: 1.4,
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '0.5rem',
              maxWidth: '100%',
            }}
          >
            <p style={{ margin: 0, maxWidth: '100%' }}>
              {'App by '}
              <a href="http://red.ht/cai-team" target="_blank" rel="noreferrer">
                red.ht/cai team
              </a>
            </p>
            <p style={{ margin: 0 }}>Version {__APP_VERSION__}</p>
            <a
              href="https://github.com/rh-aiservices-bu/school-of-sardeenz"
              target="_blank"
              rel="noreferrer"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.5rem',
                maxWidth: '100%',
                fontSize: 'var(--pf-t--global--font--size--xs)',
                lineHeight: 1.25,
              }}
            >
              <img
                src={isDarkTheme ? githubLogoWhite : githubLogo}
                alt="GitHub logo"
                style={{ height: '20px', flex: 'none' }}
              />
              <span style={{ minWidth: 0 }}>{t('sidebar.sourceOnGitHub')}</span>
            </a>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.25rem 1rem',
                maxWidth: '100%',
                fontSize: 'var(--pf-t--global--font--size--xs)',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <img
                  src={isDarkTheme ? starLogoWhite : starLogo}
                  alt=""
                  style={{ height: '15px', flex: 'none' }}
                  aria-hidden="true"
                />
                <span className="pf-v6-screen-reader">Stars</span>
                <span>{repoStars !== null ? `${repoStars}` : '-'}</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <img
                  src={isDarkTheme ? forkLogoWhite : forkLogo}
                  alt=""
                  style={{ height: '15px', flex: 'none' }}
                  aria-hidden="true"
                />
                <span className="pf-v6-screen-reader">Forks</span>
                <span>{repoForks !== null ? `${repoForks}` : '-'}</span>
              </span>
            </div>
          </div>
        </aside>
      </PageSidebarBody>
    </PageSidebar>
  );

  return (
    <>
      <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />
      <Page
        masthead={masthead}
        sidebar={sidebar}
        skipToContent={<SkipToContent href="#main-content">{t('skipToContent')}</SkipToContent>}
        mainContainerId="main-content"
        notificationDrawer={<NotificationDrawer />}
        isNotificationDrawerExpanded={isDrawerOpen}
        isContentFilled
      >
        {children}
      </Page>
    </>
  );
}
