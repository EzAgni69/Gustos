"use client";

import { ReactNode, useState, useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { 
  Building2, 
  Store, 
  Users, 
  UtensilsCrossed, 
  Package, 
  Users2, 
  LineChart, 
  Menu,
  Bell,
  Search,
  LogOut,
  ClipboardList,
  LayoutGrid,
  BarChart3,
  Settings,
  X,
  ChevronRight,
  CalendarDays,
  MessageSquare,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { FEATURES } from "@gusto/core-logic";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api-client";
import { endSession } from "@/lib/outlet-context";
import { PageErrorBoundary } from "@/components/shared/PageErrorBoundary";
import { SocketProvider } from "@/lib/socket-context";
import { QuickNav, AlertsBell } from "@/components/shared/HeaderTools";
import { UplinkIndicator } from "@/components/shared/UplinkIndicator";
import { ServerStatusBanner } from "@/components/shared/ServerStatusBanner";

const MANAGER_ROLES = ["SUPER_ADMIN", "OWNER", "MANAGER"];

/**
 * `everyone`: also of use to cashiers, waiters and chefs; the server refuses them the rest.
 * `released: false`: comes in a later phase (see FEATURES in @gusto/core-logic).
 */
const allNavItems: { title: string; href: string; icon: LucideIcon; everyone?: boolean; released?: boolean }[] = [
  {
    title: "Overview",
    href: "/",
    icon: LineChart,
  },
  {
    title: "Organizations",
    href: "/organizations",
    icon: Building2,
  },
  {
    title: "Outlets",
    href: "/outlets",
    icon: Store,
    everyone: true,
  },
  {
    title: "Menu Management",
    href: "/menu",
    icon: UtensilsCrossed,
    everyone: true,
  },
  {
    title: "Orders",
    href: "/orders",
    icon: ClipboardList,
  },
  {
    title: "Approvals",
    href: "/approvals",
    icon: ShieldCheck,
  },
  {
    title: "Tables",
    href: "/tables",
    icon: LayoutGrid,
    everyone: true,
  },
  {
    title: "Inventory",
    href: "/inventory",
    icon: Package,
    released: FEATURES.inventory,
  },
  {
    title: "Customers",
    href: "/customers",
    icon: Users2,
    everyone: true,
    released: FEATURES.customers,
  },
  {
    title: "CRM",
    href: "/crm",
    icon: MessageSquare,
    released: FEATURES.crm,
  },
  {
    title: "Staff",
    href: "/staff",
    icon: Users,
  },
  {
    title: "HR",
    href: "/hr",
    icon: CalendarDays,
    released: FEATURES.hr,
  },
  {
    title: "Reports",
    href: "/reports",
    icon: BarChart3,
  },
  {
    title: "Settings",
    href: "/settings",
    icon: Settings,
  },
];
const sidebarNavItems = allNavItems.filter((i) => i.released !== false);
const isPageOf = (href: string, pathname: string) => pathname === href || pathname.startsWith(`${href}/`);

export default function DashboardLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [userName, setUserName] = useState("");
  const [userRole, setUserRole] = useState("");
  // Everything until the role is known, so the menu does not jump for managers
  const navItems = userRole && !MANAGER_ROLES.includes(userRole) ? sidebarNavItems.filter((i) => i.everyone) : sidebarNavItems;

  // Fetch current user name
  useEffect(() => {
    const loadUser = async () => {
      const res = await apiFetch<{ name: string; role: string }>("/auth/me");
      if (res.success && res.data) {
        setUserName(res.data.name);
        setUserRole(res.data.role);
      }
    };
    loadUser();
  }, []);

  // Close mobile menu on route change
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  // Opened by a bookmark or as the first page after signing in
  const notReleased = allNavItems.some((i) => i.released === false && isPageOf(i.href, pathname));
  const forManagersOnly = navItems !== sidebarNavItems && !navItems.some((i) => isPageOf(i.href, pathname));

  // Get current page title for breadcrumb
  const currentPage = sidebarNavItems.find(
    (item) =>
      item.href === pathname ||
      (item.href !== "/" && pathname.startsWith(item.href))
  );

  // A plain value, not a component: a component made here would be rebuilt (and lose its scroll position) on every render
  const sidebarContent = (
    <>
      <div className="h-16 flex items-center px-6 border-b border-gray-200 shrink-0">
        <Link href="/" className="flex items-center gap-2 font-bold text-xl text-gray-900 tracking-tight">
          <img src="/logo.png" alt="Gusto's" className="h-8 object-contain" />
          Gusto's ERP
        </Link>
      </div>
      
      <nav className="flex-1 overflow-y-auto py-4 px-3 space-y-1">
        {navItems.map((item) => {
          const isActive = pathname === item.href || (item.href !== "/" && pathname.startsWith(item.href));
          
          return (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors",
                isActive
                  ? "bg-blue-50 text-blue-700"
                  : "text-gray-600 hover:text-gray-900 hover:bg-gray-100"
              )}
            >
              <item.icon className={cn("w-5 h-5", isActive ? "text-blue-600" : "text-gray-400")} />
              {item.title}
            </Link>
          );
        })}
      </nav>
      
      {/* User Info + Logout */}
      <div className="p-4 border-t border-gray-200 shrink-0">
        {userName && (
          <div className="flex items-center gap-3 px-3 py-2 mb-2">
            <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-blue-600 to-indigo-600 flex items-center justify-center text-white text-xs font-bold shadow-sm">
              {userName.charAt(0).toUpperCase()}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-gray-900 truncate">{userName}</p>
              <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider">{userRole}</p>
            </div>
          </div>
        )}
        <Button 
          variant="ghost" 
          className="w-full justify-start text-gray-600 hover:text-red-600 hover:bg-red-50"
          onClick={() => endSession()}
        >
          <LogOut className="mr-2 w-5 h-5 text-gray-400" />
          Logout
        </Button>
      </div>
    </>
  );

  return (
    <SocketProvider>
      <div className="min-h-screen bg-gray-50 flex">
        {/* Desktop Sidebar */}
        <aside className="w-64 bg-white border-r border-gray-200 hidden md:flex flex-col fixed inset-y-0 z-10">
          {sidebarContent}
        </aside>

        {/* Mobile Sidebar Overlay */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-50 md:hidden">
            {/* Backdrop */}
            <div
              className="absolute inset-0 bg-black/30 backdrop-blur-sm animate-in fade-in-0 duration-200"
              onClick={() => setMobileMenuOpen(false)}
            />
            {/* Drawer */}
            <aside className="absolute inset-y-0 left-0 w-72 bg-white flex flex-col shadow-2xl animate-in slide-in-from-left-5 duration-300">
              <div className="absolute top-4 right-4">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setMobileMenuOpen(false)}
                  className="text-gray-400 hover:text-gray-600"
                >
                  <X className="w-5 h-5" />
                </Button>
              </div>
              {sidebarContent}
            </aside>
          </div>
        )}

        {/* Main Content */}
        <main className="min-w-0 flex-1 md:pl-64 flex flex-col min-h-screen">
          {/* Topbar */}
          <header className="h-16 bg-white/80 backdrop-blur-md border-b border-gray-200 sticky top-0 z-20 flex items-center justify-between px-4 sm:px-6">
            <div className="flex items-center gap-4">
              <Button
                variant="ghost"
                size="icon"
                className="md:hidden"
                onClick={() => setMobileMenuOpen(true)}
              >
                <Menu className="w-5 h-5" />
              </Button>
              
              <Link href="/" className="flex md:hidden items-center gap-2 font-bold text-base text-gray-900 tracking-tight">
                <img src="/logo.png" alt="Gusto's" className="h-7 object-contain" />
                <span>Gusto's ERP</span>
              </Link>
              
              {/* Breadcrumb */}
              <div className="hidden sm:flex items-center gap-1.5 text-sm">
                <Link href="/" className="text-gray-400 hover:text-gray-600 transition-colors">
                  Dashboard
                </Link>
                {currentPage && currentPage.href !== "/" && (
                  <>
                    <ChevronRight className="w-3 h-3 text-gray-300" />
                    <span className="font-medium text-gray-700">{currentPage.title}</span>
                  </>
                )}
              </div>

              <QuickNav items={navItems} />
            </div>
            
            <div className="flex items-center gap-3">
              <UplinkIndicator />

              <AlertsBell />
              
              <div className="h-8 w-8 rounded-full bg-gradient-to-tr from-blue-600 to-indigo-600 shadow-sm overflow-hidden border-2 border-white flex items-center justify-center text-white text-xs font-bold">
                {userName ? userName.charAt(0).toUpperCase() : ""}
              </div>
            </div>
          </header>

          <ServerStatusBanner />

          {/* Page Content */}
          <div className="flex-1 p-4 sm:p-6 lg:p-8 overflow-auto">
            {/* The key lets a page that crashed not take the next one with it */}
            <PageErrorBoundary key={pathname}>
              {notReleased || forManagersOnly ? (
                <div className="mx-auto max-w-md py-16 text-center">
                  <h1 className="text-lg font-semibold text-gray-900">{notReleased ? "This page is not available" : "This page is for managers"}</h1>
                  <p className="mt-1 text-sm text-gray-500">{notReleased ? "You can open:" : "With your account you can open:"}</p>
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    {navItems.map((i) => (
                      <Link key={i.href} href={i.href} className="rounded-md border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50">
                        {i.title}
                      </Link>
                    ))}
                  </div>
                </div>
              ) : (
                children
              )}
            </PageErrorBoundary>
          </div>
        </main>
      </div>
    </SocketProvider>
  );
}
