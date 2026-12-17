using System.Windows;

namespace ArchiveBox;

public partial class Login : Window
{
    private readonly bool create;
    public Login(Window owner, bool create, string server)
    {
        InitializeComponent();
        Owner = owner;
        this.create = create;
        Title = create ? "Create administrator" : "Sign in";
        Heading.Text = create ? "Create your administrator account" : "Sign in to " + server;
        Submit.Content = create ? "Create and start" : "Sign in";
        Username.Focus();
    }
    private void Accept(object sender, RoutedEventArgs e)
    {
        if (string.IsNullOrWhiteSpace(Username.Text) || Password.Password.Length < (create ? 12 : 1))
            Error.Text = create ? "Enter a username and a password of at least 12 characters." : "Enter your username and password.";
        else DialogResult = true;
    }
}
